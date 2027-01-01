import { addBreadcrumb, captureException, instrumentDurableObjectWithSentry, instrumentWorkflowWithSentry, logger, startSpan, withSentry } from "@sentry/cloudflare";
import { DurableObject, WorkflowEntrypoint, env } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { createSentryTelemetry } from "@tiger/core/sentry-sink";
import { telemetryOptions, type TelemetryEnv } from "@tiger/core/telemetry";
import type { DiscordGateway as DiscordGatewayBase } from "./discord-gateway-object.ts";
import { withAiRelay } from "./ai-relay.ts";
import { e2eRoute, routeDiscordToFake, type E2eStageEnv } from "./e2e-stage.ts";
import type { EventObject as EventObjectBase } from "./events-object.ts";
import type { Env } from "./index.ts";
import type { PrepDraftWorkflow as PrepDraftWorkflowBase } from "./prep-draft-workflow.ts";

type BotWorker = typeof import("./index.ts").default;

type PrepDraftEnv = Parameters<typeof import("./prep-draft-workflow.ts").runPrepDraftWorkflow>[0];

type PrepDraftParams = Parameters<PrepDraftWorkflowBase["run"]>[0]["payload"];

type PrepDraftResult = Awaited<ReturnType<PrepDraftWorkflowBase["run"]>>;

type DiscordGatewayEnv = ConstructorParameters<typeof DiscordGatewayBase>[1];

type EventObjectEnv = ConstructorParameters<typeof EventObjectBase>[1];

// SAFETY: All three classes use the same Worker bindings. Every telemetry field is optional.
const workerOptions = () => telemetryOptions(env as TelemetryEnv);

const loadWorker = async (): Promise<BotWorker> => (await import("./index.ts")).default;

class LazyPrepDraftWorkflow extends WorkflowEntrypoint<PrepDraftEnv, PrepDraftParams, PrepDraftResult> {
  public override async run(event: Readonly<WorkflowEvent<PrepDraftParams>>, step: WorkflowStep): Promise<PrepDraftResult> {
    const { runPrepDraftWorkflow } = await import("./prep-draft-workflow.ts");

    return runPrepDraftWorkflow(withAiRelay(this.env), event, step);
  }
}

class LazyDiscordGateway extends DurableObject<DiscordGatewayEnv> {
  private instance: Promise<DiscordGatewayBase> | undefined;

  private load(): Promise<DiscordGatewayBase> {
    if (this.instance === undefined) {
      this.instance = import("./discord-gateway-object.ts")
        .then(({ DiscordGateway: Target }) => new Target(this.ctx, withAiRelay(this.env)))
        .catch(error => {
          this.instance = undefined;
          throw error;
        });
    }

    return this.instance;
  }

  public async handle(...args: Parameters<DiscordGatewayBase["handle"]>): ReturnType<DiscordGatewayBase["handle"]> {
    return (await this.load()).handle(...args);
  }

  public async ensure(): Promise<void> {
    await (await this.load()).ensure();
  }

  public override async alarm(): Promise<void> {
    await (await this.load()).alarm();
  }
}

class LazyEventObject extends DurableObject<EventObjectEnv> {
  private instance: Promise<EventObjectBase> | undefined;

  private load(): Promise<EventObjectBase> {
    if (this.instance === undefined) {
      this.instance = import("./events-object.ts")
        .then(({ EventObject: Target }) => new Target(this.ctx, this.env))
        .catch(error => {
          this.instance = undefined;
          throw error;
        });
    }

    return this.instance;
  }

  public async create(...args: Parameters<EventObjectBase["create"]>): ReturnType<EventObjectBase["create"]> {
    return (await this.load()).create(...args);
  }

  public async peekCreate(...args: Parameters<EventObjectBase["peekCreate"]>): ReturnType<EventObjectBase["peekCreate"]> {
    return (await this.load()).peekCreate(...args);
  }

  public async peekClearedPublishEdit(...args: Parameters<EventObjectBase["peekClearedPublishEdit"]>): ReturnType<EventObjectBase["peekClearedPublishEdit"]> {
    return (await this.load()).peekClearedPublishEdit(...args);
  }

  public async peekEditOperation(...args: Parameters<EventObjectBase["peekEditOperation"]>): ReturnType<EventObjectBase["peekEditOperation"]> {
    return (await this.load()).peekEditOperation(...args);
  }

  public async read(...args: Parameters<EventObjectBase["read"]>): ReturnType<EventObjectBase["read"]> {
    return (await this.load()).read(...args);
  }

  public async effectiveAttendance(): ReturnType<EventObjectBase["effectiveAttendance"]> {
    return (await this.load()).effectiveAttendance();
  }

  public async signup(...args: Parameters<EventObjectBase["signup"]>): ReturnType<EventObjectBase["signup"]> {
    return (await this.load()).signup(...args);
  }

  public async edit(...args: Parameters<EventObjectBase["edit"]>): ReturnType<EventObjectBase["edit"]> {
    return (await this.load()).edit(...args);
  }

  public async transition(...args: Parameters<EventObjectBase["transition"]>): ReturnType<EventObjectBase["transition"]> {
    return (await this.load()).transition(...args);
  }

  public async remove(...args: Parameters<EventObjectBase["remove"]>): ReturnType<EventObjectBase["remove"]> {
    return (await this.load()).remove(...args);
  }

  public async repostCard(): ReturnType<EventObjectBase["repostCard"]> {
    return (await this.load()).repostCard();
  }

  public async moveCard(...args: Parameters<EventObjectBase["moveCard"]>): ReturnType<EventObjectBase["moveCard"]> {
    return (await this.load()).moveCard(...args);
  }

  public async confirmCard(): ReturnType<EventObjectBase["confirmCard"]> {
    return (await this.load()).confirmCard();
  }

  public async reconcileRole(...args: Parameters<EventObjectBase["reconcileRole"]>): ReturnType<EventObjectBase["reconcileRole"]> {
    return (await this.load()).reconcileRole(...args);
  }

  public async wake(): Promise<void> {
    await (await this.load()).wake();
  }

  public override async alarm(): Promise<void> {
    await (await this.load()).alarm();
  }
}

export const PrepDraftWorkflow = instrumentWorkflowWithSentry(workerOptions, LazyPrepDraftWorkflow);

export class RaidReviewWorkflow extends WorkflowEntrypoint<Env, unknown> {
  public override async run(): Promise<void> {}
}

export class ProposalExecution extends DurableObject {}

export class Clarification extends DurableObject {}

export const DiscordGateway = instrumentDurableObjectWithSentry(workerOptions, LazyDiscordGateway);

export const EventObject = instrumentDurableObjectWithSentry(workerOptions, LazyEventObject);

// SAFETY: `env` is this Worker's bindings; every field the hook reads is optional and checked before use.
routeDiscordToFake(env as Partial<E2eStageEnv>);

const sentryTelemetry = createSentryTelemetry({ addBreadcrumb, captureException, logger, startSpan });

export default withSentry(telemetryOptions, {
  async fetch(request: Request, workerEnv: Env & E2eStageEnv, context: Parameters<BotWorker["fetch"]>[2]): Promise<Response> {
    const worker = await loadWorker();
    const routed = withAiRelay(workerEnv);

    return await e2eRoute<Env & E2eStageEnv>(request, routed, worker) ?? worker.fetch(request, routed, context, sentryTelemetry);
  },
  async queue(batch: Parameters<BotWorker["queue"]>[0], workerEnv: Env, context: Parameters<BotWorker["queue"]>[2]): Promise<void> {
    await (await loadWorker()).queue(batch, withAiRelay(workerEnv), context, sentryTelemetry);
  },
  async scheduled(controller: Parameters<BotWorker["scheduled"]>[0], workerEnv: Env): Promise<void> {
    await (await loadWorker()).scheduled(controller, withAiRelay(workerEnv), sentryTelemetry);
  },
});
