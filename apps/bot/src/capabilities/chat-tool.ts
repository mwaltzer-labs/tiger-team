import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import { toError } from "@tiger/core/error";
import { toolDefinition } from "./agent.ts";
import type { D1Failed } from "../stores/d1.ts";
import type { Capability, FailureOf, Contract, InvalidInput, Stop } from "./contract.ts";
import { projection } from "./projection.ts";
import { parseArguments, type Call } from "./tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

export type Chat =
  | { readonly arguments: "none" }
  | {
    readonly arguments: "optional" | "required" | "blank";
    readonly invalid: string | Schema.JsonObject | ((input: Schema.Json) => string);
    readonly json?: "plain";
    readonly normalize?: (input: Schema.Json) => Schema.Json;
  };

export interface ChatContract extends Contract {
  readonly parameters: object;
  readonly chat: Chat;
}

export type ChatAccess<E = never, R = never> = () => Effect.Effect<{ readonly error: string } | null, E, R>;

type ServiceProvider<P, SE = never, SR = never> =
  | Context.Context<P>
  | ((call: Call) => Context.Context<P> | Effect.Effect<Context.Context<P>, SE, SR>);

function resolveServices<P, SE, SR>(services: ServiceProvider<P, SE, SR>, call: Call): Effect.Effect<Context.Context<P>, SE, SR> {
  const provided = Predicate.isFunction(services) ? services(call) : services;

  return Effect.isEffect(provided) ? provided : Effect.succeed(provided);
}

function jsonTool<C extends Contract, R, E extends FailureOf<C> | Stop, P, AE, AR, SE, SR>(
  capability: Capability<C, R, E>,
  services: ServiceProvider<P, SE, SR>,
  parse: (raw: string) => Schema.Json,
  invalid: (error: InvalidInput, input: Schema.Json) => string,
  authorize?: ChatAccess<AE, AR>,
): ReadOnlyTextTool<Error | D1Failed | AE | SE, Exclude<R, P> | AR | SR> {
  const reply = projection(capability);

  return {
    definition: toolDefinition(capability.contract),
    run: (raw, call) => Effect.gen(function* () {
      if (authorize !== undefined) {
        const denied = yield* authorize();

        if (denied !== null) return JSON.stringify(denied);
      }

      const input = yield* Effect.try({ try: () => parse(raw), catch: toError });
      const resolved = yield* resolveServices(services, call);
      const result = yield* reply(input, resolved);

      return Result.isSuccess(result)
        ? JSON.stringify(result.success.json)
        : yield* Effect.try({ try: () => invalid(result.failure, input), catch: toError });
    }),
  };
}

export function plannerTool<C extends Contract, R, E extends FailureOf<C> | Stop, P>(capability: Capability<C, R, E>, services: ServiceProvider<P>): ReadOnlyTextTool<Error | D1Failed, Exclude<R, P>> {
  return jsonTool<C, R, E, P, never, never, never, never>(capability, services, raw => parseArguments(raw, "strict"), error => {
    throw new Schema.SchemaError(new SchemaIssue.InvalidValue({ message: error.message }));
  });
}

function chatCodec(chat: Chat) {
  return {
    parse: (raw: string): Schema.Json => {
      if (chat.arguments === "none" || (chat.arguments === "blank" && raw.trim() === "")) return {};
      const parsed = parseArguments(raw, chat.json);
      const base = parsed === null && chat.arguments === "optional" ? {} : parsed;

      return chat.normalize === undefined ? base : chat.normalize(base);
    },
    invalid: (error: InvalidInput, input: Schema.Json): string => {
      if (chat.arguments === "none") throw error;

      const invalid = Predicate.isFunction(chat.invalid) ? chat.invalid(input) : chat.invalid;

      return JSON.stringify(Predicate.isString(invalid) ? { error: invalid } : invalid);
    },
  };
}

export function chatTool<C extends ChatContract, R, E extends FailureOf<C> | Stop, P, AE = never, AR = never, SE = never, SR = never>(
  capability: Capability<C, R, E>,
  services: ServiceProvider<P, SE, SR>,
  authorize?: ChatAccess<AE, AR>,
): ReadOnlyTextTool<Error | D1Failed | AE | SE, Exclude<R, P> | AR | SR> {
  const codec = chatCodec(capability.contract.chat);

  return jsonTool(capability, services, codec.parse, codec.invalid, authorize);
}
