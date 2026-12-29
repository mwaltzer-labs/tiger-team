import * as Context from "effect/Context";
import { chatTool } from "./capabilities/chat-tool.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { readSkillAction, VisibleGuides, type Skill, type SkillReference } from "./capabilities/skills.ts";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { BotSkill } from "@tiger/core/pi-bot";
import { legacyToolAccess, toolAccess, type ToolAccess } from "./agent-tool-registry.ts";
import { SKILL_REFERENCE_FILES } from "./agent-skill-references-data.ts";
import { SKILL_FILES } from "./agent-skills-data.ts";
import { BOT_CARTRIDGES } from "./cartridges.ts";
import type { BotCartridgeDefinition } from "./cartridges/types.ts";

const header = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{2,40}$/u)),
  description: Schema.String,
  tools: Schema.String,
  uses: Schema.optional(Schema.String),
});

const decodeHeader = Schema.decodeUnknownSync(header, strictFields);

function frontMatter(file: string, text: string, kind: "skill" | "reference") {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(text);

  if (match === null) throw new Error(`The ${kind} file ${file} has no front matter.`);
  const fields: Record<string, string> = {};

  for (const line of (match[1] ?? "").split("\n")) {
    const split = /^([a-z]+):\s*(.*)$/u.exec(line);

    if (split === null) throw new Error(`The ${kind} file ${file} has a bad front matter line: ${line}`);
    fields[split[1] ?? ""] = (split[2] ?? "").trim();
  }

  return { fields, body: (match[2] ?? "").trim() };
}

export function parseSkill(file: string, text: string): Skill {
  const { fields, body } = frontMatter(file, text, "skill");
  const parsed = decodeHeader(fields);

  const list = (value: string | undefined): string[] => (value ?? "").split(",").map(name => name.trim()).filter(name => name !== "");

  return { name: parsed.name, description: parsed.description, tools: list(parsed.tools), uses: list(parsed.uses), body };
}

const CONDITIONAL_DIRECTIVE = /<!-- if-(skill|tool):([a-z][a-z0-9_-]*) -->((?:(?!<!-- (?:\/?if-(?:skill|tool)|else)\b)[\s\S])*)(?:<!-- else -->((?:(?!<!-- (?:\/?if-(?:skill|tool)|else)\b)[\s\S])*))?<!-- \/if-\1 -->/gu;

const UNRESOLVED_DIRECTIVE = /<!--\s*\/?(?:if-(?:skill|tool)\b|else\b)/u;

function resolveSkillConditionals(
  text: string,
  availableSkills: ReadonlySet<string>,
  hasTool: (name: string) => boolean,
): string {
  let resolved = text;

  for (;;) {
    const next = resolved.replace(
      CONDITIONAL_DIRECTIVE,
      (_match, kind: string, target: string, whenPresent: string, whenAbsent: string | undefined) => {
        const active = kind === "skill" ? availableSkills.has(target) : hasTool(target);

        return active ? whenPresent : (whenAbsent ?? "");
      },
    );

    if (next === resolved) break;
    resolved = next;
  }

  if (UNRESOLVED_DIRECTIVE.test(resolved)) {
    throw new Error("Unbalanced conditional skill directive.");
  }

  return resolved;
}

function cartridgeAccessLookup(cartridges: readonly BotCartridgeDefinition[]): (name: string) => ToolAccess | undefined {
  const cartridgeAccess = new Map<string, ToolAccess>();

  for (const cartridge of cartridges) {
    for (const [name, access] of Object.entries(cartridge.access)) cartridgeAccess.set(name, access);
  }

  return (name: string): ToolAccess | undefined =>
    cartridgeAccess.get(name) ?? legacyToolAccess(name);
}

export function skillsWithCartridges(cartridges: readonly BotCartridgeDefinition[] = BOT_CARTRIDGES): readonly Skill[] {
  const accessOf = cartridgeAccessLookup(cartridges);

  const filterDeclaredTools = (parsed: Skill, audience?: "member" | "officer"): Skill => ({
    ...parsed,
    tools: audience === "officer" ? parsed.tools : parsed.tools.filter(name => accessOf(name) !== undefined),
    uses: parsed.uses.filter(name => accessOf(name) !== undefined),
  });

  const seenCartridgeSkillFiles = new Map<string, { readonly markdown: string; readonly audience: "member" | "officer" }>();

  const cartridgeSkills = cartridges.flatMap(cartridge =>
    (cartridge.skills ?? []).flatMap(skill => {
      if (Object.hasOwn(SKILL_FILES, skill.file)) {
        throw new Error(`Bot cartridge ${cartridge.id} duplicates skill file ${skill.file}.`);
      }

      const existing = seenCartridgeSkillFiles.get(skill.file);

      if (existing !== undefined) {
        if (existing.markdown === skill.markdown && existing.audience === cartridge.audience) {
          return [];
        }

        throw new Error(`Bot cartridge ${cartridge.id} duplicates skill file ${skill.file}.`);
      }

      seenCartridgeSkillFiles.set(skill.file, { markdown: skill.markdown, audience: cartridge.audience });

      const parsed = parseSkill(skill.file, skill.markdown);

      if (cartridge.audience === "officer") {
        for (const toolName of parsed.tools) {
          const access = accessOf(toolName);

          if (access === undefined || access.who === "member") {
            throw new Error(`Officer bot cartridge ${cartridge.id} skill ${parsed.name} cannot own non-officer tool ${toolName}.`);
          }
        }
      }

      if (cartridge.audience === "member") {
        for (const toolName of [...parsed.tools, ...parsed.uses]) {
          const access = accessOf(toolName);

          if (access !== undefined && access.who !== "member") {
            throw new Error(`Member bot cartridge ${cartridge.id} skill ${parsed.name} cannot reference non-member tool ${toolName}.`);
          }
        }
      }

      return [{ ...filterDeclaredTools(parsed, cartridge.audience), audience: cartridge.audience }];
    }),
  );

  const assembled = [
    ...Object.entries(SKILL_FILES).map(([file, text]) => filterDeclaredTools(parseSkill(file, text))),
    ...cartridgeSkills,
  ];

  const availableSkills = new Set(assembled.map(skill => skill.name));
  const hasTool = (name: string): boolean => accessOf(name) !== undefined;

  return assembled
    .map(skill => ({
      ...skill,
      description: resolveSkillConditionals(skill.description, availableSkills, hasTool).trim(),
      body: resolveSkillConditionals(skill.body, availableSkills, hasTool).trim(),
    }))
    .sort((left, right) => left.name.localeCompare(right.name, "en"));
}

export const SKILLS: readonly Skill[] = skillsWithCartridges(BOT_CARTRIDGES);

const officerOnly = (skill: Skill): boolean =>
  skill.audience === "officer"
  || (skill.tools.length > 0 && skill.tools.every(name => toolAccess(name)?.who !== "member"));

const MEMBER_SKILLS: readonly Skill[] = SKILLS.filter(skill => !officerOnly(skill));

const OFFICER_SKILLS: readonly Skill[] = SKILLS;

function buildSkillByTool(skills: readonly Skill[]): ReadonlyMap<string, Skill> {
  const index = new Map<string, Skill>();

  for (const skill of skills) {
    for (const tool of skill.tools) {
      if (!index.has(tool)) index.set(tool, skill);
    }
  }

  return index;
}

const MEMBER_SKILL_BY_TOOL = buildSkillByTool(MEMBER_SKILLS);

const OFFICER_SKILL_BY_TOOL = buildSkillByTool(OFFICER_SKILLS);

const MEMBER_SKILL_INDEX = MEMBER_SKILLS.map(skill => `- ${skill.name}: ${skill.description}`).join("\n");

const OFFICER_SKILL_INDEX = OFFICER_SKILLS.map(skill => `- ${skill.name}: ${skill.description}`).join("\n");

export function skillsFor(officer: boolean, catalog: readonly Skill[] = SKILLS): readonly Skill[] {
  if (catalog === SKILLS) return officer ? OFFICER_SKILLS : MEMBER_SKILLS;

  return catalog.filter(skill => officer || !officerOnly(skill));
}

export function agentSkillCatalog(officer: boolean, catalog: readonly Skill[] = SKILLS): BotSkill[] {
  return skillsFor(officer, catalog).map(({ name, description, tools, uses }) => ({ name, description, tools: [...tools, ...uses] }));
}

export function skillOf(tool: string, officer = false, catalog: readonly Skill[] = SKILLS): Skill | undefined {
  if (catalog === SKILLS) return (officer ? OFFICER_SKILL_BY_TOOL : MEMBER_SKILL_BY_TOOL).get(tool);

  return skillsFor(officer, catalog).find(skill => skill.tools.includes(tool));
}

export function skillIndex(officer: boolean, catalog: readonly Skill[] = SKILLS): string {
  if (catalog === SKILLS) return officer ? OFFICER_SKILL_INDEX : MEMBER_SKILL_INDEX;

  return skillsFor(officer, catalog).map(skill => `- ${skill.name}: ${skill.description}`).join("\n");
}

const referenceHeader = Schema.Struct({ description: Schema.String.check(Schema.isMinCodePoints(20), Schema.isMaxCodePoints(220)) });

const decodeReferenceHeader = Schema.decodeUnknownSync(referenceHeader, strictFields);

export function parseReference(file: string, text: string): SkillReference {
  const name = /^([a-z][a-z0-9-]{2,40})\/([a-z][a-z0-9-]{2,40})\.md$/u.exec(file);

  if (name === null) throw new Error(`The reference file ${file} must be <skill>/<topic>.md.`);
  const { fields, body } = frontMatter(file, text, "reference");

  return { id: `${name[1]}/${name[2]}`, skill: name[1] ?? "", description: decodeReferenceHeader(fields).description, body };
}

export function referencesWithCartridges(
  cartridges: readonly BotCartridgeDefinition[] = BOT_CARTRIDGES,
  parsedSkills?: readonly Skill[],
): readonly SkillReference[] {
  const legacyReferences: Readonly<Record<string, string>> = SKILL_REFERENCE_FILES;
  const accessOf = cartridgeAccessLookup(cartridges);

  const availableSkills = parsedSkills !== undefined
    ? new Set(parsedSkills.map(skill => skill.name))
    : new Set<string>([
      ...Object.entries(SKILL_FILES).map(([file, text]) => parseSkill(file, text).name),
      ...cartridges.flatMap(cartridge => (cartridge.skills ?? []).map(skill => parseSkill(skill.file, skill.markdown).name)),
    ]);

  const hasTool = (name: string): boolean => accessOf(name) !== undefined;
  const seenCartridgeRefs = new Map<string, { readonly markdown: string; readonly audience: "member" | "officer" }>();

  const cartridgeReferences = cartridges.flatMap(cartridge =>
    (cartridge.skills ?? []).flatMap(skill => {
      const refs = skill.references ?? [];

      if (refs.length === 0) return [];
      const parsedSkill = parseSkill(skill.file, skill.markdown);

      return refs.flatMap(reference => {
        if (Object.hasOwn(legacyReferences, reference.file)) {
          throw new Error(`Bot cartridge ${cartridge.id} duplicates skill reference file ${reference.file}.`);
        }

        const existing = seenCartridgeRefs.get(reference.file);

        if (existing !== undefined) {
          if (existing.markdown === reference.markdown && existing.audience === cartridge.audience) {
            return [];
          }

          throw new Error(`Bot cartridge ${cartridge.id} duplicates skill reference file ${reference.file}.`);
        }

        seenCartridgeRefs.set(reference.file, { markdown: reference.markdown, audience: cartridge.audience });

        const parsedRef = parseReference(reference.file, reference.markdown);

        if (parsedRef.skill !== parsedSkill.name) {
          throw new Error(`Bot cartridge ${cartridge.id} skill reference ${parsedRef.id} must belong to its own skill ${parsedSkill.name}.`);
        }

        return [{ ...parsedRef, audience: cartridge.audience }];
      });
    }),
  );

  return [
    ...Object.entries(legacyReferences).map(([file, text]) => parseReference(file, text)),
    ...cartridgeReferences,
  ]
    .map(reference => ({
      ...reference,
      description: resolveSkillConditionals(reference.description, availableSkills, hasTool).trim(),
      body: resolveSkillConditionals(reference.body, availableSkills, hasTool).trim(),
    }))
    .sort((left, right) => left.id.localeCompare(right.id, "en"));
}

export const SKILL_REFERENCES: readonly SkillReference[] = referencesWithCartridges(BOT_CARTRIDGES, SKILLS);

const MEMBER_VISIBLE_SKILLS = new Set(MEMBER_SKILLS.map(skill => skill.name));

const OFFICER_VISIBLE_SKILLS = new Set(OFFICER_SKILLS.map(skill => skill.name));

const MEMBER_REFERENCES: readonly SkillReference[] = SKILL_REFERENCES.filter(reference => reference.audience !== "officer" && MEMBER_VISIBLE_SKILLS.has(reference.skill));

const OFFICER_REFERENCES: readonly SkillReference[] = SKILL_REFERENCES.filter(reference => OFFICER_VISIBLE_SKILLS.has(reference.skill));

export function referencesFor(
  officer: boolean,
  catalog: readonly SkillReference[] = SKILL_REFERENCES,
  skills: readonly Skill[] = SKILLS,
): readonly SkillReference[] {
  if (catalog === SKILL_REFERENCES && skills === SKILLS) return officer ? OFFICER_REFERENCES : MEMBER_REFERENCES;
  const visible = new Set(skillsFor(officer, skills).map(skill => skill.name));

  return catalog.filter(reference => (officer || reference.audience !== "officer") && visible.has(reference.skill));
}

export function readSkillTool(
  officer: boolean,
  catalog: readonly SkillReference[] = SKILL_REFERENCES,
  skills: readonly Skill[] = SKILLS,
): ReadOnlyTextTool {
  return chatTool(readSkillAction, Context.make(VisibleGuides, { allowed: skillsFor(officer, skills), references: referencesFor(officer, catalog, skills) }));
}
