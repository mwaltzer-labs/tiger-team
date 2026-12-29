import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { D1Failed } from "../stores/d1.ts";
import { InvalidInput, lazyValue, runEffect, strictFields, type Capability, type Contract, type FailureOf, type OutputOf, type Stop } from "./contract.ts";
import { effectParameters, strictParameters } from "./effect-parameters.ts";
import { LeaseLost } from "./lease.ts";
import type { Call } from "./tool-call.ts";

export interface Answer<C extends Contract> {
  readonly value: OutputOf<C> | FailureOf<C>;
  readonly json: C["output"]["Encoded"] | C["failure"]["Encoded"];
}

const WIRE_PARAMETERS_CACHE = new WeakMap<Contract, object>();

function wireParameters(contract: Contract & { readonly parameters?: object }, cache: WeakMap<Contract, object> = WIRE_PARAMETERS_CACHE) {
  if (contract.parameters !== undefined) return contract.parameters;
  const known = cache.get(contract);

  if (known !== undefined) return known;
  const input = Schema.toType(contract.input);
  const built = contract.decodeOptions === undefined ? effectParameters(input) : strictParameters(input);

  cache.set(contract, built);

  return built;
}

export function wireTool<S, F, R>(
  contract: Contract & { readonly parameters?: object },
  schemas: {
    readonly output: Schema.Codec<S, unknown, never, never>;
    readonly failure: Schema.Codec<F, unknown, never, never>;
  },
  run: (raw: string, call: Call) => Effect.Effect<S | F, Error, R>,
): ReadOnlyTextTool<Error, R> {
  const decode = lazyValue(() => Schema.decodeUnknownSync(Schema.Union([schemas.output, schemas.failure]), strictFields));

  return {
    definition: { type: "function", function: { name: contract.name, description: contract.description, parameters: wireParameters(contract) } },
    run: (raw, call) => Effect.map(run(raw, call), reply => JSON.stringify(decode()(reply))),
  };
}

export function projection<C extends Contract, R, E extends FailureOf<C> | Stop>(capability: Capability<C, R, E>) {
  const { contract } = capability;
  const output = lazyValue(() => Schema.encodeSync(contract.output, strictFields));
  const failure = lazyValue(() => Schema.encodeSync(contract.failure, strictFields));

  return <P>(input: Schema.Json | C["input"]["Encoded"], services: Context.Context<P>): Effect.Effect<Result.Result<Answer<C>, InvalidInput>, Stop, Exclude<R, P>> =>
    Effect.flatMap(Effect.result(runEffect(capability, input, services)), (result): Effect.Effect<Result.Result<Answer<C>, InvalidInput>, Stop> => {
      if (Result.isSuccess(result)) return Effect.succeed(Result.succeed({ value: result.success, json: output()(result.success) }));

      if (result.failure instanceof InvalidInput) return Effect.succeed(Result.fail(result.failure));

      if (result.failure instanceof D1Failed || result.failure instanceof LeaseLost) return Effect.fail(result.failure);

      return Effect.succeed(Result.succeed({ value: result.failure, json: failure()(result.failure) }));
    });
}
