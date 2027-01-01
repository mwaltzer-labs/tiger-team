import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { Output } from "alchemy/Output";
import type * as Config from "effect/Config";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";

export type AssertAssignable<Expected, Actual extends Expected> = Actual;

type RequiredPropertyKeys<Target> = {
  [Key in keyof Target]-?: {} extends Pick<Target, Key> ? never : Key;
}[keyof Target];

type UnionKeys<Target> = Target extends Target ? keyof Target : never;

type MissingRequiredKeys<Provided, Consumer> = [Provided] extends [never]
  ? RequiredPropertyKeys<Consumer>
  : Provided extends Provided
    ? {
        [Key in RequiredPropertyKeys<Consumer>]: Key extends RequiredPropertyKeys<Provided> & keyof Provided
          ? undefined extends Provided[Key]
            ? undefined extends Consumer[Key] ? never : Key
            : never
          : Key;
      }[RequiredPropertyKeys<Consumer>]
    : never;

type UndeclaredKeys<Provided, Consumer, AllowedExtra extends PropertyKey = never> = Exclude<
  UnionKeys<Provided>,
  keyof Consumer | AllowedExtra
>;

type IsAny<Value> = 0 extends 1 & Value ? true : false;

type NonNull<Value> = Exclude<Value, null | undefined>;

type HasMethod<Value, Name extends PropertyKey> = NonNull<Value> extends {
  readonly [Key in Name]: (...args: never[]) => infer _Result;
}
  ? true
  : false;

type HasOptionalMethod<Value, Name extends PropertyKey> = NonNull<Value> extends {
  readonly [Key in Name]?: (...args: never[]) => infer _Result;
}
  ? Name extends keyof NonNull<Value>
    ? true
    : false
  : false;

type AlchemyAiBinding = Cloudflare.AIBinding;

type AlchemyBrowserBinding = Cloudflare.BrowserBinding;

type AlchemyVpcService = Cloudflare.VpcService.VpcService;

type ProvidedBindingCategory<Value> = IsAny<Value> extends true
  ? never
  : Value extends AlchemyBrowserBinding
    ? "browser"
    : Value extends AlchemyAiBinding
      ? "ai"
      : Value extends Output<infer Inner, infer _Req>
        ? ProvidedBindingCategory<Inner>
        : Value extends Config.Config<infer Inner>
          ? ProvidedBindingCategory<Inner>
          : Value extends Effect.Effect<infer Inner, infer _Err, infer _Req>
            ? ProvidedBindingCategory<Inner>
            : [NonNull<Value>] extends [string | Redacted.Redacted<string>]
              ? "text"
              : Value extends Cloudflare.D1.Database
                ? "d1"
                : Value extends Cloudflare.R2.Bucket
                  ? "r2_bucket"
                  : Value extends Cloudflare.Queues.Queue
                    ? "queue"
                    : Value extends Cloudflare.AnalyticsEngine.Dataset
                      ? "analytics_engine"
                      : Value extends Cloudflare.WorkflowLike<infer _Params>
                        ? "workflow"
                        : Value extends Cloudflare.DurableObjectLike
                          ? "durable_object_namespace"
                          : Value extends Cloudflare.WorkerEntrypointBinding<infer _Entry> | Cloudflare.Worker | AlchemyVpcService
                            ? "service"
                            : ConsumerBindingCategories<Value>;

type ConsumerBindingCategories<Value> = IsAny<Value> extends true
  ? never
  : [NonNull<Value>] extends [string]
    ? "text"
    : HasMethod<Value, "prepare"> extends true
      ? "d1"
      : HasMethod<Value, "send"> extends true
        ? "queue"
        : HasMethod<Value, "quickAction"> extends true
          ? "browser"
          : HasMethod<Value, "run"> extends true
            ? "ai" | "service"
            : HasOptionalMethod<Value, "websearch"> extends true
              ? "ai" | "service"
              : HasMethod<Value, "writeDataPoint"> extends true
                ? "analytics_engine"
                : HasMethod<Value, "create"> extends true
                  ? "workflow"
                  : HasMethod<Value, "createBatch"> extends true
                    ? "workflow"
                    : HasMethod<Value, "getByName"> extends true
                      ? "durable_object_namespace"
                      : HasMethod<Value, "idFromName"> extends true
                        ? "durable_object_namespace"
                        : HasMethod<Value, "get"> extends true
                          ? "r2_bucket"
                          : HasMethod<Value, "fetch"> extends true
                            ? "service"
                            : HasMethod<Value, "startBot"> extends true
                              ? "service"
                              : never;

type IncompatibleBindingViolations<Provided, Consumer> = Provided extends Provided
  ? {
      [Key in keyof Provided & keyof Consumer]: [Exclude<Provided[Key], undefined>] extends [never]
        ? never
        : ProvidedBindingCategory<Exclude<Provided[Key], undefined>> extends never
          ? readonly ["unclassified-provided", Key]
          : ProvidedBindingCategory<Exclude<Provided[Key], undefined>> extends ConsumerBindingCategories<Consumer[Key]>
            ? never
            : readonly [
                "kind-mismatch",
                Key,
                ProvidedBindingCategory<Exclude<Provided[Key], undefined>>,
                ConsumerBindingCategories<Consumer[Key]>,
              ];
    }[keyof Provided & keyof Consumer]
  : never;

export type BindingContractViolations<
  Provided,
  Consumer,
  AllowedExtra extends PropertyKey = never,
> =
  | (MissingRequiredKeys<Provided, Consumer> extends never
      ? never
      : readonly ["missing-required", MissingRequiredKeys<Provided, Consumer>])
  | (UndeclaredKeys<Provided, Consumer, AllowedExtra> extends never
      ? never
      : readonly ["undeclared", UndeclaredKeys<Provided, Consumer, AllowedExtra>])
  | IncompatibleBindingViolations<Provided, Consumer>;

export type AssertNoViolations<Violations extends never> = Violations;

export type CheckedOutput<OutputValue, _Contract> = OutputValue;
