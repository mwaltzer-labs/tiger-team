import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { AGENT_TOOLS, toolAccess, type AgentToolName, type BlockedTools } from "../agent-tool-registry.ts";
import type { Chat } from "./chat-tool.ts";
import { CommandList, type DiscordApplicationCommand } from "./command-definition.ts";
import { DISCORD_SUBCOMMAND_GROUP_TYPE, DISCORD_SUBCOMMAND_TYPE } from "./command-types.ts";
import { defineContract, implement, strictFields } from "./contract.ts";
import { effectParameters } from "./effect-parameters.ts";

const SUMMARY_CHARS = 80;

const DESCRIPTION = "Discover exact Discord slash-command help and the bot capabilities available to this caller. Use for 'what commands or tools can you use', '/away options', or how to invoke a capability. Pass optional command (such as \"raid log\" or \"officer raid roster\") to return only that command path without the full tool list. Returns public registration metadata: subcommands, option types, required flags, choices, limits, autocomplete, contexts and permissions, plus caller-accessible tool names, a one-sentence summary of each tool, read/write effects and result privacy. It also lists the names of tools that this caller cannot use here, with the reason: give that reason, never say you cannot do it. Read-only: runs no command or other tool. Never returns tool parameter schemas or private records, or officer-only commands to members.";

const DISCOVERY_NOTE = "Read-only discovery. This runs no command or other tool. tools lists what this caller can use here. blocked lists the other tools with the reason to give. Tool input schemas are not included.";

const SCOPED_DISCOVERY_NOTE = "Read-only command help filtered to the requested command path after caller access checks. Omit command to list all commands and tools. Tool input schemas are not included.";

const READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false } as const;

export function toolSummary(description: string): string {
  const first = description.trim().split(/(?<=[.!?])\s/u)[0] ?? "";

  return first.length <= SUMMARY_CHARS ? first : `${first.slice(0, SUMMARY_CHARS - 1).trimEnd()}…`;
}

export const DiscoverCapabilitiesInput = Schema.Struct({
  command: Schema.optionalKey(Schema.String.check(Schema.isMaxCodePoints(64))),
});

export type DiscoverCapabilitiesInput = typeof DiscoverCapabilitiesInput.Type;

function filterCommands(commands: readonly DiscordApplicationCommand[], rawPath: string): DiscordApplicationCommand[] {
  const tokens = rawPath.trim().replace(/^\/+/u, "").toLowerCase().split(/\s+/u).filter(Boolean);

  if (tokens.length === 0) return [...commands];

  if (tokens.length > 3) return [];
  const [root, sub1, sub2] = tokens;
  const matched: DiscordApplicationCommand[] = [];

  for (const command of commands) {
    if (command.name.toLowerCase() !== root) continue;

    if (sub1 === undefined) {
      matched.push(command);
      continue;
    }

    if (!("options" in command) || command.options === undefined) continue;

    const narrowed: Extract<DiscordApplicationCommand, { readonly options: readonly { readonly type: 1 | 2 }[] }>["options"][number][] = [];

    for (const option of command.options) {
      if (option.type !== DISCORD_SUBCOMMAND_TYPE && option.type !== DISCORD_SUBCOMMAND_GROUP_TYPE) continue;

      if (option.name.toLowerCase() !== sub1) continue;

      if (sub2 === undefined) {
        narrowed.push(option);
        continue;
      }

      if (option.type !== DISCORD_SUBCOMMAND_GROUP_TYPE) continue;

      const subOptions = option.options.filter(sub => sub.name.toLowerCase() === sub2);

      if (subOptions.length > 0) narrowed.push({ ...option, options: subOptions });
    }

    if (narrowed.length > 0) matched.push({ ...command, options: narrowed });
  }

  return matched;
}

const Labels = Schema.Record(Schema.String, Schema.String);

export const CommandFieldGuide = Schema.Struct({
  commandTypes: Labels, optionTypes: Labels, integrationTypes: Labels, contexts: Labels,
  defaults: Schema.Struct({ required: Schema.Boolean, autocomplete: Schema.Boolean, default_member_permissions: Schema.String }),
  permissions: Labels, limits: Schema.String,
});

export const DiscoveredTool = Schema.Struct({
  name: Schema.String, description: Schema.String, access: Schema.Literals(["read", "write"]),
  resultPrivacy: Schema.Literals(["private_to_the_caller", "no_private_result_data"]),
});

export const DiscoverCapabilitiesOutput = Schema.Struct({
  note: Schema.String, commandFieldGuide: CommandFieldGuide, commands: CommandList,
  tools: Schema.Array(DiscoveredTool),
  blocked: Schema.Array(Schema.Struct({ reason: Schema.String, tools: Schema.mutable(Schema.Array(Schema.String)) })),
});

export type DiscoverCapabilitiesOutput = typeof DiscoverCapabilitiesOutput.Type;

export interface ListedTool {
  readonly name: string;
  readonly description?: string | undefined;
}

export class CapabilityCatalog extends Context.Service<CapabilityCatalog, {
  readonly commands: typeof CommandList.Type;
  readonly commandFieldGuide: typeof CommandFieldGuide.Type;
  readonly tools: () => Effect.Effect<readonly ListedTool[]>;
  readonly blocked: readonly BlockedTools[];
}>()("tiger/capabilities/CapabilityCatalog") {}

const DISCOVER_CAPABILITIES_PARAMETERS = effectParameters(DiscoverCapabilitiesInput, strictFields);

export const discoverCapabilitiesContract = defineContract({
  name: "discover_capabilities" satisfies AgentToolName,
  description: DESCRIPTION,
  access: AGENT_TOOLS.discover_capabilities,
  parameters: DISCOVER_CAPABILITIES_PARAMETERS,
  chat: {
    arguments: "optional",
    invalid: "Pass an optional command name or path string (up to 64 characters), or no arguments.",
    normalize: input => {
      if (Predicate.isObject(input) && !Array.isArray(input) && Predicate.isString(input["command"])) {
        return { command: input["command"] };
      }

      return {};
    },
  } as const satisfies Chat,
  decodeOptions: strictFields,
  input: DiscoverCapabilitiesInput,
  output: DiscoverCapabilitiesOutput,
  failure: Schema.Never,
  annotations: READ,
});

export const discoverCapabilities = implement(discoverCapabilitiesContract, input => Effect.gen(function*() {
  const { commands, commandFieldGuide, tools, blocked } = yield* CapabilityCatalog;
  const requested = input.command?.trim() ?? "";

  if (requested !== "") {
    return { note: SCOPED_DISCOVERY_NOTE, commandFieldGuide, commands: filterCommands(commands, requested), tools: [], blocked: [] };
  }

  const listed = yield* tools();
  const summarized: (typeof DiscoveredTool.Type)[] = [];

  for (const { name, description } of listed) {
    const access = toolAccess(name);

    if (access === undefined) {
      return yield* Effect.die(new Error(`The tool ${name} is not in the registry of the agent tools.`));
    }

    summarized.push({
      name,
      description: toolSummary(description ?? ""),
      access: access.access,
      resultPrivacy: access.private ? "private_to_the_caller" : "no_private_result_data",
    });
  }

  return { note: DISCOVERY_NOTE, commandFieldGuide, commands, tools: summarized, blocked };
}));
