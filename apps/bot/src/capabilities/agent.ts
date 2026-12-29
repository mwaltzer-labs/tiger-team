import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { AiToolDefinition } from "@tiger/core/application";
import { AGENT_TOOLS, type AgentToolName, type ToolAccess } from "../agent-tool-registry.ts";
import { defineContract, type Capability, type Contract, type FailureOf, type OutputOf, type Stop } from "./contract.ts";
import { effectParameters, strictParameters } from "./effect-parameters.ts";
import { projection } from "./projection.ts";
import { parseArguments } from "./tool-call.ts";
import type { D1Failed } from "../stores/d1.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

type ResultSchema = Contract["output"] & {
  readonly Encoded: Schema.JsonObject;
};

interface AgentContract extends Contract {
  readonly name: AgentToolName;
  readonly output: ResultSchema;
  readonly failure: ResultSchema;
  readonly access: ToolAccess;
}

export function defineAgentContract<const C extends Omit<AgentContract, "access">>(contract: C) {
  return defineContract({ ...contract, access: AGENT_TOOLS[contract.name] });
}

function inputParameters(contract: Contract) {
  const input = Schema.toType(contract.input);

  return contract.decodeOptions === undefined ? effectParameters(input) : strictParameters(input);
}

const DEFAULT_DEFINITION_CACHE = new WeakMap<Contract, AiToolDefinition>();

export function toolDefinition(contract: Contract & { readonly parameters?: object }, cache: WeakMap<Contract, AiToolDefinition> = DEFAULT_DEFINITION_CACHE): AiToolDefinition {
  const known = cache.get(contract);

  if (known !== undefined) return known;
  const { name, description, parameters = inputParameters(contract) } = contract;
  const definition: AiToolDefinition = { type: "function", function: { name, description, parameters } };

  cache.set(contract, definition);

  return definition;
}

export function textTool<C extends AgentContract, R, E extends FailureOf<C> | Stop, P>(capability: Capability<C, R, E>, services: Context.Context<P>, text: (result: OutputOf<C> | FailureOf<C>) => string): ReadOnlyTextTool<Error | D1Failed, Exclude<R, P>> {
  const { contract } = capability;
  const reply = projection(capability);

  return {
    definition: toolDefinition(contract),
    access: contract.access.access,
    run: args => Effect.gen(function* () {
      const input = parseArguments(args, "agent");
      const result = yield* reply(input, services);

      if (Result.isSuccess(result)) return JSON.stringify({ ...result.success.json, text: text(result.success.value) });

      return JSON.stringify({ error: Predicate.isObject(input) ? `The arguments do not fit ${contract.name}: ${result.failure.message}` : "The arguments must be a JSON object." });
    }),
  };
}
