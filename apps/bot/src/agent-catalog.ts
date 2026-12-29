import * as Effect from "effect/Effect";
import type { AiToolDefinition } from "@tiger/core/application";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { evaluateToolAccess, toolAccess, type ToolCallerContext } from "./agent-tool-registry.ts";
import type { Skill } from "./capabilities/skills.ts";
import { skillOf } from "./agent-skills.ts";

export type Audience = "member" | "officer";

const CROSS_TOOL_SENTENCE = / For [^.]*, use ([a-z]+_[a-z0-9_]+)\./gu;

function stripUnavailableToolReferrals(description: string): string {
  return description.replace(CROSS_TOOL_SENTENCE, (sentence, toolName: string) =>
    toolAccess(toolName) === undefined ? "" : sentence);
}

const MEMBER_POINTER_CACHE = new WeakMap<AiToolDefinition, AiToolDefinition>();

const OFFICER_POINTER_CACHE = new WeakMap<AiToolDefinition, AiToolDefinition>();

export function withSkillPointer(
  definition: AiToolDefinition,
  audience: Audience = "member",
  catalog?: readonly Skill[],
): AiToolDefinition {
  if (catalog === undefined) {
    const cache = audience === "officer" ? OFFICER_POINTER_CACHE : MEMBER_POINTER_CACHE;
    const known = cache.get(definition);

    if (known !== undefined) return known;
    const fn = definition.function;
    const skill = skillOf(fn.name, audience === "officer");
    const pointer = skill === undefined ? "" : ` Skill: ${skill.name} (read_skill).`;
    const baseDescription = stripUnavailableToolReferrals(fn.description ?? "");
    const description = `${baseDescription}${pointer}`.trim();
    const updated: AiToolDefinition = { ...definition, function: { ...fn, description } };

    cache.set(definition, updated);

    return updated;
  }

  const fn = definition.function;
  const skill = skillOf(fn.name, audience === "officer", catalog);
  const pointer = skill === undefined ? "" : ` Skill: ${skill.name} (read_skill).`;
  const baseDescription = stripUnavailableToolReferrals(fn.description ?? "");
  const description = `${baseDescription}${pointer}`.trim();

  return { ...definition, function: { ...fn, description } };
}

type GroupTools<R> = readonly ReadOnlyTextTool<Error, R>[];

export interface ToolGroup<Context, R = never> {
  readonly name: string;
  readonly audience: Audience;
  readonly tools: (context: Context, listed: () => GroupTools<R>) => GroupTools<R> | Effect.Effect<GroupTools<R>, never, R>;
}

export function projectCatalog<Context, R = never>(
  groups: readonly ToolGroup<Context, R>[],
  context: Context,
  caller: ToolCallerContext,
): Effect.Effect<ReadOnlyTextTool<Error, R>[], never, R> {
  return Effect.gen(function* () {
    const owners = new Map<string, string>();
    const tools: ReadOnlyTextTool<Error, R>[] = [];
    const listed = () => tools;

    const callerAudience: Audience = caller.holds.has("officer") ? "officer" : "member";

    for (const group of groups) {
      if (group.audience === "officer" && !caller.holds.has("officer")) continue;
      const made = group.tools(context, listed);
      const resolved = Effect.isEffect(made) ? yield* made : made;

      for (const tool of resolved) {
        const name = tool.definition.function.name;
        const owner = owners.get(name);

        if (owner !== undefined) throw new Error(`The tool ${name} is in two groups of the agent tools: ${owner} and ${group.name}.`);
        owners.set(name, group.name);
        const access = toolAccess(name);

        if (access === undefined) throw new Error(`The tool ${name} is not in the registry of the agent tools.`);

        if (!evaluateToolAccess(access, caller).allowed) continue;

        tools.push({ ...tool, access: access.access, definition: withSkillPointer(tool.definition, callerAudience) });
      }
    }

    return tools;
  });
}
