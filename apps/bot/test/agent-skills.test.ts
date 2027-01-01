import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import * as Effect from "effect/Effect";
import { botRunRequest } from "@tiger/core/pi-bot";
import { fixtureId } from "../corpus/world.ts";
import { TOOL_RESULT_BYTES } from "@tiger/core/pi-bot";
import { EVIDENCE_FILE, expandEvidence, parseEvidence, referenceFiles, renderReferenceData, renderSkillData } from "../scripts/build-skills.ts";
import { AGENT_TOOLS, toolAccess, rolesOf } from "../src/agent-tool-registry.ts";
import { GUILD_SYSTEM } from "../src/agent-request.ts";
import { agentSkillCatalog, SKILLS, SKILL_REFERENCES, parseReference, parseSkill, readSkillTool, referencesFor, referencesWithCartridges, skillIndex, skillOf, skillsFor, skillsWithCartridges } from "../src/agent-skills.ts";
import { defineContract } from "../src/capabilities/contract.ts";
import { BOT_CARTRIDGES } from "../src/cartridges.ts";
import { defineCartridgeDefinition } from "../src/cartridges/types.ts";
import * as Context from "effect/Context";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { chatTool } from "../src/capabilities/chat-tool.ts";
import { InvalidInput } from "../src/capabilities/contract.ts";
import { readSkillAction, VisibleGuides, type Skill, type SkillReference } from "../src/capabilities/skills.ts";
import { SKILL_REFERENCE_FILES } from "../src/agent-skill-references-data.ts";
import { SKILL_FILES } from "../src/agent-skills-data.ts";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { skillUsage } from "../src/skill-usage.ts";
import { quietStack } from "./quiet-stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, runCapability as run, runPure } from "./run-effect.ts";

const decodeBotRunRequest = Schema.decodeUnknownSync(botRunRequest, { onExcessProperty: "error" });

const READ_SKILL_INVALID = "Give the name of a skill, or a list of up to 8 names. A reference needs its id, such as raid-logs/queries. Read at most 8 names and 8 references in one call.";

const META = new Set(["read_skill"]);

const SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));

const GENERIC = /^(?:a |an |the )?(?:helper|helpers|utility|utilities|general|generic|misc|miscellaneous|various|stuff|things|tool|tools|skill|skills|default|other|other things|anything)\b/iu;

async function officerTools() {
  const stack = quietStack();
  const row = { message_id: "700000000000000100", channel_id: "700000000000000101", requester_id: fixtureId("member.m02"), request_text: "x", created_at: stack.now, reference_id: null };
  const tools = (await runEffect(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, { holds: rolesOf("gm"), dm: true, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" })));
  stack.close();

  return tools;
}

const owner = (tool: string): Skill[] => SKILLS.filter(skill => skill.tools.includes(tool));

test("every skill guide tool list matches registry access and updated guides match audience rules", () => {
  assert.equal(Object.values(AGENT_TOOLS).some(access => "dmOnly" in access), false);

  const memberSkillNames = new Set(skillsFor(false).map(skill => skill.name));

  const rawSkills = [
    ...Object.entries(SKILL_FILES).map(([file, text]) => parseSkill(file, text)),
    ...BOT_CARTRIDGES.flatMap(cartridge => (cartridge.skills ?? []).map(skill => parseSkill(skill.file, skill.markdown))),
  ];

  for (const raw of rawSkills) {
    for (const toolName of [...raw.tools, ...raw.uses]) {
      assert.ok(toolAccess(toolName) !== undefined, `${raw.name} front matter references unknown tool ${toolName}`);
    }
  }

  for (const skill of SKILLS) {
    const memberVisible = memberSkillNames.has(skill.name);

    for (const toolName of [...skill.tools, ...skill.uses]) {
      const access = toolAccess(toolName);
      assert.ok(access !== undefined, `${skill.name} references unknown tool ${toolName}`);

      if (memberVisible) {
        assert.equal(access.who, "member", `member-visible skill ${skill.name} lists officer tool ${toolName}`);
      }
    }

    if (!memberVisible && skill.tools.length > 0) {
      for (const toolName of skill.tools) {
        assert.notEqual(toolAccess(toolName)?.who, "member", `officer-only skill ${skill.name} owns non-officer tool ${toolName}`);
      }
    }
  }

  const guildProfessions = SKILLS.find(skill => skill.name === "guild-professions");
  assert.ok(guildProfessions !== undefined);
  assert.doesNotMatch(`${guildProfessions.description}\n${guildProfessions.body}`, /only in a DM|DM only|DM-only|in a DM:|Officers only/iu);

  const reminder = SKILLS.find(skill => skill.name === "officer-profession-reminder");
  assert.ok(reminder !== undefined);
  assert.doesNotMatch(`${reminder.description}\n${reminder.body}`, /only in a DM|DM only|DM-only/iu);
});

test("the agent request schema accepts the member and officer skill lists", () => {
  const request = { requestId: "skill-test", actorId: "test", system: "Use a skill.", prompt: "When do we raid?", mode: "agent", tools: [] };

  assert.equal(decodeBotRunRequest(request).skills, undefined);

  for (const officer of [false, true]) {
    const skills = decodeBotRunRequest({ ...request, skills: agentSkillCatalog(officer) }).skills;

    assert.deepEqual(skills?.map(skill => skill.name), skillsFor(officer).map(skill => skill.name));
  }
});

test("the shared prompt and member skills omit officer tool and skill names", () => {
  const memberSkills = skillsFor(false);
  const officerSkills = skillsFor(true).filter(skill => !memberSkills.includes(skill)).map(skill => skill.name);
  const officerTools = Object.entries(AGENT_TOOLS).filter(([, access]) => access.who !== "member").map(([name]) => name);
  const texts = [GUILD_SYSTEM, ...[...memberSkills, ...referencesFor(false)].flatMap(skill => [skill.description, skill.body])];

  for (const text of texts) {
    for (const name of [...officerSkills, ...officerTools]) {
      const reference = name === "undo" ? /`(?:tools\.)?undo(?:`|\()/u : new RegExp(`(?<![a-z0-9_-])${name}(?![a-z0-9_-])`, "iu");

      assert.doesNotMatch(text, reference);
    }
  }

  for (const skill of agentSkillCatalog(false)) {
    assert.ok(skill.tools.every(name => !officerTools.includes(name)), skill.name);
  }
});

test("the generated skill data is the Markdown files", () => {
  assert.equal(readFileSync(new URL("../src/agent-skills-data.ts", import.meta.url), "utf8"), renderSkillData(SKILLS_DIR), "run: npm run skills --workspace @tiger/bot");
  assert.equal(readFileSync(new URL("../src/agent-skill-references-data.ts", import.meta.url), "utf8"), renderReferenceData(), "run: npm run skills --workspace @tiger/bot");
  assert.deepEqual(Object.keys(SKILL_REFERENCE_FILES), referenceFiles());
  assert.deepEqual(Object.keys(SKILL_FILES).sort(), readdirSync(SKILLS_DIR).filter(name => name.endsWith(".md")).sort());
});

test("the Google Sheet example reads the BiS tab from a JSON tool result", async () => {
  const example = SKILL_FILES["links-and-images.md"].split("```js").find(block => block.includes("sheet.tabs"))?.split("```")[0];
  assert.ok(example);
  const tabs: (string | undefined)[] = [];

  const tools = {
    read_source({ tab }: { tab?: string }) {
      tabs.push(tab);

      return JSON.stringify({ tabs: [{ name: "Overview" }, { name: "BiS" }] });
    },
  };

  await runInNewContext(`(async () => {\n${example}\n})()`, { tools });
  assert.deepEqual(tabs, [undefined, "BiS"]);
});

const exampleOf = (file: keyof typeof SKILL_FILES, call: string): string => {
  const example = SKILL_FILES[file].split("```js").find(block => block.split("```")[0]?.includes(call))?.split("```")[0];
  assert.ok(example, call);

  return example;
};

test("the undo example undoes the latest change of the caller, not of another officer", async () => {
  const example = exampleOf("discord-undo-and-settings.md", "tools.undo(").replaceAll("<caller.id>", "caller");
  const undone: string[] = [];

  const tools = {
    recent_admin_changes: () => JSON.stringify({ changes: [{ changeId: "2", requester: "other" }, { changeId: "1", requester: "caller" }] }),
    undo({ changeId }: { changeId: string }) {
      undone.push(changeId);

      return JSON.stringify({ ok: true });
    },
  };

  await runInNewContext(`(async () => {\n${example}\n})()`, { tools });
  assert.deepEqual(undone, ["1"]);
});

test("each run example asks which run is meant before it changes one of two matches", async () => {
  const run = (eventId: string, extra: Readonly<Record<string, string>>) => ({ eventId, version: 1, kind: "raid", canReschedule: true, canCancel: true, canDelete: true, signupsOpen: true, repeatsWeekly: true, ...extra });

  for (const [call, title] of [["tools.reschedule_run(", "Deadmines"], ["tools.join_run(", "Deadmines"], ["tools.cancel_run(", "Stockades"], ["tools.delete_run(", "Stockades"], ["tools.cancel_raid_series(", "Karazhan"]] as const) {
    const example = exampleOf("guild-runs.md", call);
    const first = run("a", { title, organizerTime: "Wed, Nov 11, 8:00 PM CST" });
    const second = run("b", { title, organizerTime: "Sun, Nov 15, 8:00 PM CST" });
    const later = run("c", { title, organizerTime: "Wed, Nov 18, 8:00 PM CST" });

    for (const [runs, expected] of [[[first, second], 0], [[first], 1]] as const) {
      const changed: string[] = [];

      const change = ({ eventId }: { eventId: string }) => {
        changed.push(eventId);

        return "{}";
      };

      const tools = { guild_runs: () => JSON.stringify({ runs }), reschedule_run: change, join_run: change, cancel_run: change, delete_run: change, cancel_raid_series: change };

      await runInNewContext(`(async () => {\n${example}\n})()`, { tools });
      assert.equal(changed.length, expected, `${call} with ${runs.length} matches`);
    }

    if (call !== "tools.cancel_raid_series(") continue;
    let stopped = 0;

    const tools = {
      guild_runs: () => JSON.stringify({ runs: [first, later] }),
      cancel_raid_series() {
        stopped += 1;

        return "{}";
      },
    };


    await runInNewContext(`(async () => {\n${example}\n})()`, { tools });
    assert.equal(stopped, 1, "two weeks of one series are one match");
  }
});

test("the registry and the real tool list have the same names", async () => {
  assert.deepEqual((await officerTools()).map(tool => tool.definition.function.name).sort(), Object.keys(AGENT_TOOLS).sort());
});

test("every tool is owned by exactly one skill, and no skill names a tool that does not exist", () => {
  for (const name of Object.keys(AGENT_TOOLS)) {
    if (META.has(name)) continue;
    assert.equal(owner(name).length, 1, `${name} must be owned by exactly one skill; found ${owner(name).map(skill => skill.name).join(", ") || "none"}`);
  }

  for (const skill of SKILLS) for (const name of skill.uses) assert.ok(owner(name).length === 1 && !skill.tools.includes(name), `${skill.name} uses ${name}, which must belong to another skill`);
});

test("each skill description is a precise one-line trigger", () => {
  const seen = new Set<string>();

  for (const skill of SKILLS) {
    const { description } = skill;
    assert.ok(description.trim() !== "", `${skill.name}: empty description`);
    assert.ok(description.length >= 40 && description.length <= 220, `${skill.name}: ${description.length} characters; use 40 to 220`);
    assert.ok(!description.includes("\n"), `${skill.name}: one line`);
    assert.ok(!GENERIC.test(description), `${skill.name}: too generic: ${description}`);
    assert.ok(description.split(/[,:]/u).length >= 4, `${skill.name}: name at least three triggers (separated by commas) after the topic and a colon: ${description}`);
    assert.ok(!seen.has(description), `${skill.name}: duplicate description`);
    seen.add(description);
  }
});

test("each tool description is nonempty, distinct, not generic, and points to its skill", async () => {
  const seen = new Set<string>();

  for (const tool of await officerTools()) {
    const { name, description } = tool.definition.function;
    assert.ok((description ?? "").trim().length >= 40, `${name}: description too short`);
    assert.ok(!GENERIC.test(description ?? ""), `${name}: too generic`);
    assert.ok(!seen.has(description ?? ""), `${name}: duplicate description`);
    seen.add(description ?? "");

    if (META.has(name)) continue;
    assert.equal((description ?? "").match(/Skill: [a-z-]+ \(read_skill\)\./gu)?.length, 1, name);
    assert.match(description ?? "", new RegExp(`Skill: ${owner(name)[0]?.name} \\(read_skill\\)\\.$`, "u"), `${name}: the description must end with a pointer to its skill`);
  }
});

test("each skill file has WHEN, HOW and WHEN NOT, real example requests, and a code mode example for each tool it owns", () => {
  for (const skill of SKILLS) {
    for (const heading of ["## When to use", "## How", "## When not"]) assert.ok(skill.body.includes(heading), `${skill.name}: missing ${heading}`);
    assert.ok(/^- "/mu.test(skill.body), `${skill.name}: give at least one quoted example request`);
    const code = [...skill.body.matchAll(/```js\n([\s\S]*?)```/gu)].map(match => match[1] ?? "").join("\n");
    assert.ok(code !== "", `${skill.name}: missing a js example`);

    for (const tool of skill.tools) {
      assert.ok(skill.body.includes(`\`${tool}`), `${skill.name}: the HOW part must name \`${tool}\` with its inputs`);
      assert.ok(code.includes(`tools.${tool}(`), `${skill.name}: the example must call tools.${tool}(`);
    }

    for (const tool of skill.uses) assert.ok(skill.body.includes(`\`${tool}`), `${skill.name}: say how it uses ${tool}`);

    if (skill.tools.length + skill.uses.length > 1) assert.match(skill.body, /Order|first|then/u, `${skill.name}: a skill with more than one tool states the order`);
  }
});

test("the real example requests of the skills are in the corpus", () => {
  const corpus = [readFileSync(new URL("../corpus/historical-inputs.json", import.meta.url), "utf8"), readFileSync(new URL("./agent-live/extra-cases.ts", import.meta.url), "utf8")].join("\n").replaceAll("\\\"", "\"").replaceAll("\\n", "\n").toLowerCase();
  const missing: string[] = [];

  for (const skill of SKILLS) {
    const part = /## When to use\n([\s\S]*?)\n## How/u.exec(skill.body)?.[1] ?? "";

    for (const line of part.split("\n").filter(item => item.startsWith("- \""))) {
      const quoted = /^- "(.*?)"(?: \(.*\))?$/u.exec(line)?.[1] ?? "";
      const text = quoted.split("...")[0]?.replaceAll("\\\"", "\"").replaceAll("\"", "”").toLowerCase() ?? "";

      if (text !== "" && !corpus.replaceAll("\"", "”").includes(text) && !corpus.includes(text.replaceAll("”", "\""))) missing.push(`${skill.name}: ${quoted}`);
    }
  }

  assert.deepEqual(missing, [], "these examples are not in apps/bot/corpus/historical-inputs.json or the extra cases");
});

test("a member sees only the skills of the tools they have, and cannot load an officer skill", async () => {
  const member = skillsFor(false).map(skill => skill.name);
  const officer = skillsFor(true).map(skill => skill.name);

  assert.ok(officer.includes("discord-channel-access") && !member.includes("discord-channel-access"));
  assert.ok(member.includes("wow-macros") && member.includes("raid-and-roster"));
  assert.ok(!skillIndex(false).includes("discord-"));
  assert.ok(skillIndex(true).includes("discord-read: "));

  const loaded = Schema.decodeUnknownSync(Schema.Struct({ skills: Schema.Array(Schema.Struct({ name: Schema.String })), unknown: Schema.Array(Schema.String) }))(JSON.parse(await runPure(readSkillTool(false).run(JSON.stringify({ names: ["wow-macros", "discord-roles-members", "nothing"] })))));
  assert.deepEqual(loaded.skills.map(skill => skill.name), ["wow-macros"]);
  assert.deepEqual(loaded.unknown, ["discord-roles-members", "nothing"]);
  assert.match(await runPure(readSkillTool(true).run(JSON.stringify({ names: "discord-roles-members" }))), /member_ban/u);
});

test("the Raid Tools guide skill is in every member's index and covers the addon questions", async () => {
  const skill = skillsFor(false).find(item => item.name === "raid-tools-guide");

  assert.ok(skill, "members must see raid-tools-guide");
  assert.match(skill.description, /strateg/iu);
  assert.match(skillIndex(false), /raid-tools-guide: /u);

  const loaded = Schema.decodeUnknownSync(Schema.Struct({ skills: Schema.Array(Schema.Struct({ name: Schema.String, instructions: Schema.String })) }))(JSON.parse(await runPure(readSkillTool(false).run(JSON.stringify({ names: "raid-tools-guide" })))));
  const text = loaded.skills[0]?.instructions ?? "";

  for (const part of ["#raid-strategies", "Confirm", "Send to the raid", "Invite all sign-ups", "Apply layout", "Planned", "/qm news", "What's new", "Right-click the percentage", "5% steps", "/qm demo", "https://tigerteam.gg/addon"]) assert.ok(text.includes(part), `the guide must say ${part}`);
  const lootGuideSkill = SKILLS.find(item => item.name === "loot-guide");
  assert.ok(lootGuideSkill !== undefined);
  assert.match(lootGuideSkill.body, /raid-tools-guide/u);
  assert.match(SKILL_FILES["boss-strategy.md"], /raid-tools-guide/u);
});

test("a skill file without front matter or with a bad line is refused", () => {
  assert.throws(() => parseSkill("x.md", "# no header"), /front matter/u);
  assert.throws(() => parseSkill("x.md", "---\nname: ok-name\nnot a field\n---\nbody"), /bad front matter/u);
  assert.throws(() => parseSkill("x.md", "---\nname: Bad Name\ndescription: x\ntools: a\n---\nbody"));
});

const loadedSchema = Schema.Struct({
  skills: Schema.Array(Schema.Struct({ name: Schema.String, instructions: Schema.String, availableReferences: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, description: Schema.String, bytes: Schema.Finite }))) })).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  references: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, instructions: Schema.String }))),
  unknown: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  unknownReferences: Schema.optional(Schema.Array(Schema.String)),
  deferred: Schema.optional(Schema.Struct({ names: Schema.Array(Schema.String), references: Schema.Array(Schema.String), why: Schema.String })),
  error: Schema.optional(Schema.String),
});

const read = async (officer: boolean, args: Readonly<Record<string, string | readonly string[]>>) => {
  const text = await runPure(readSkillTool(officer).run(JSON.stringify(args)));

  return { text, bytes: new TextEncoder().encode(text).length, ...Schema.decodeUnknownSync(loadedSchema)(JSON.parse(text)) };
};

test("a skill lists its references, and a reference loads only by its exact id and only with a skill that the caller can see", async () => {
  const first = await read(false, { names: ["raid-logs"] });
  const ids = first.skills[0]?.availableReferences?.map(reference => reference.id);

  assert.deepEqual(ids, ["raid-logs/archive-search", "raid-logs/attribution", "raid-logs/compare-report", "raid-logs/damage-comparison", "raid-logs/player-review", "raid-logs/queries"]);
  assert.equal(first.references, undefined, "a reference is not loaded unless it is asked for");
  assert.ok(first.skills[0]?.availableReferences?.every(reference => reference.bytes > 500 && reference.description.length >= 20));
  assert.equal((await read(false, { names: ["wow-macros"] })).skills[0]?.availableReferences, undefined, "a skill with no reference lists none");

  const one = await read(false, { references: "raid-logs/attribution" });
  assert.deepEqual(one.skills, []);
  assert.deepEqual(one.references?.map(reference => reference.id), ["raid-logs/attribution"]);
  assert.match(one.references?.[0]?.instructions ?? "", /recorded refresh source/u);

  for (const id of ["raid-logs/../raid-logs", "../skills/raid-logs", "raid-logs/attribution.md", "raid-logs/", "raid-logs", "RAID-LOGS/attribution", "raid-logs//attribution", "/etc/passwd", "raid-logs/shared/evidence", "shared/evidence", "raid-logs/attribution\n"]) {
    const refused = await read(false, { references: [id] });

    assert.deepEqual(refused.references, [], id);
    assert.deepEqual(refused.unknownReferences, [id], id);
  }

  assert.deepEqual((await read(false, {})).error, READ_SKILL_INVALID);
});

test("the member reference index contains the references of visible skills", () => {
  const officerOnly = SKILL_REFERENCES.filter(reference => !skillsFor(false).some(skill => skill.name === reference.skill));

  assert.deepEqual(referencesFor(false).map(reference => reference.id), SKILL_REFERENCES.filter(reference => !officerOnly.includes(reference)).map(reference => reference.id));
  assert.ok(referencesFor(true).length >= referencesFor(false).length);
});

test("every reference is authored with a name, a description and a skill, and nothing in it names a tool that the skill lacks", () => {
  assert.ok(SKILL_REFERENCES.length > 0);

  for (const reference of SKILL_REFERENCES) {
    const skill = SKILLS.find(item => item.name === reference.skill);

    assert.ok(skill, reference.id);

    for (const [, tool] of reference.body.matchAll(/\btools\.([a-z_0-9]+)/gu)) assert.ok(tool && [...skill.tools, ...skill.uses].includes(tool), reference.id);

    assert.ok(reference.body.length > 400 && reference.body.length < 12_000, `${reference.id}: ${reference.body.length} characters`);
    assert.ok(skill.body.includes(reference.id), `${skill.name} must point to ${reference.id}`);
    assert.doesNotMatch(reference.body, /\{\{/u, reference.id);
  }

  assert.throws(() => parseReference("raid-logs/x.md", "---\ndescription: a long enough description here\n---\nbody"), /must be <skill>\/<topic>/u);
  assert.throws(() => parseReference("raid-logs/queries.md", "# no header"), /front matter/u);
  assert.throws(() => parseReference("raid-logs/queries.md", "---\ndescription: short\n---\nbody"));
  assert.throws(() => parseReference("raid-logs/queries.md", "---\ndescription: a long enough description here\npath: ../x\n---\nbody"));
});

test("one read_skill answer never passes the 64000-byte tool result limit, and a larger request splits into answers that hold every part", async () => {
  const names = skillsFor(true).map(skill => skill.name);
  assert.equal(TOOL_RESULT_BYTES, 64_000);

  for (const skill of skillsFor(true)) assert.ok(new TextEncoder().encode(skill.body).length < 40_000, `${skill.name} must fit with another skill in one answer`);

  for (const reference of SKILL_REFERENCES) assert.ok(new TextEncoder().encode(reference.body).length < 40_000, reference.id);

  const heavy = ["guild-runs", "boss-strategy", "officer-raid-nights", "raid-logs", "officer-loot-awards", "raid-tools-guide", "raid-and-roster", "member-loot-gear"];
  const asked = { names: heavy, references: referencesFor(true).filter(reference => reference.skill === "raid-logs").map(reference => reference.id) };
  assert.ok(heavy.every(name => names.includes(name)));
  const bodies = heavy.map(name => SKILLS.find(skill => skill.name === name)?.body.length ?? 0).reduce((total, size) => total + size, 0);
  assert.ok(bodies > TOOL_RESULT_BYTES, `the test needs a request that is larger than one answer: ${bodies}`);

  const got = new Set<string>();
  let pending: { names: string[]; references: string[] } | undefined = asked;
  let calls = 0;

  while (pending !== undefined && calls < 10) {
    const answer: Awaited<ReturnType<typeof read>> = await read(true, pending);
    calls += 1;

    assert.ok(answer.bytes <= TOOL_RESULT_BYTES, `answer ${calls} has ${answer.bytes} bytes`);
    assert.equal(answer.error, undefined);
    assert.ok(answer.skills.length + (answer.references?.length ?? 0) > 0, "each answer makes progress");

    for (const skill of answer.skills) got.add(skill.name);

    for (const reference of answer.references ?? []) got.add(reference.id);

    if (answer.deferred === undefined) {
      pending = undefined;
    } else {
      assert.match(answer.deferred.why, /Call read_skill again with these names and references/u);
      assert.ok(answer.deferred.names.length + answer.deferred.references.length > 0);
      pending = { names: [...answer.deferred.names], references: [...answer.deferred.references] };
    }
  }

  assert.ok(calls >= 2 && calls <= 6, `the request splits into ${calls} answers`);
  assert.deepEqual([...got].sort(), [...heavy, ...asked.references].sort(), "no part is lost or repeated");

  assert.ok(names.length > 8);
  assert.match((await read(true, { names })).error ?? "", /up to 8 names/u, "more than eight names are refused with the limit");
  assert.match((await read(true, { names: ["raid-logs"], references: Array.from({ length: 9 }, () => "raid-logs/queries") })).error ?? "", /up to 8 names/u);
});

test("read_skill gives direct and chat callers the same visible guides and bounds", async () => {
  const services = Context.make(VisibleGuides, { allowed: skillsFor(false), references: referencesFor(false) });
  const input = { names: ["wow-macros", "discord-read", "wow-macros"], references: null };
  const direct = await run(readSkillAction, input, services);

  assert.ok(Result.isSuccess(direct));
  assert.deepEqual(direct.success.unknown, ["discord-read"]);
  assert.deepEqual(direct.success.skills.map(skill => skill.name), ["wow-macros"]);
  assert.equal(JSON.stringify(direct.success), await runPure(readSkillTool(false).run(JSON.stringify(input))));
});

test("a request that fits is one answer with no deferred part, and the old shape still works", async () => {
  const answer = await read(false, { names: ["wow-macros", "reminders"] });

  assert.deepEqual(answer.skills.map(skill => skill.name), ["wow-macros", "reminders"]);
  assert.equal(answer.deferred, undefined);
  assert.deepEqual(answer.unknown, []);
  assert.deepEqual((await read(false, { names: "wow-macros" })).skills.map(skill => skill.name), ["wow-macros"]);
  assert.deepEqual((await read(false, { names: ["wow-macros", "wow-macros"] })).skills.map(skill => skill.name), ["wow-macros"], "a repeated name loads once");
  assert.deepEqual((await read(false, { names: ["nothing"] })).unknown, ["nothing"]);
});

test("the shared evidence rules apply only to a file that has their tools, and no marker is left", () => {
  const rules = parseEvidence(readFileSync(EVIDENCE_FILE, "utf8"));
  const withTools = [...rules.values()].filter(rule => rule.tools.length > 0);

  assert.ok(rules.size >= 6 && withTools.length >= 3);
  assert.throws(() => expandEvidence("x.md", "{{evidence: nothing-here}}", [], rules), /unknown evidence rule/u);
  assert.throws(() => expandEvidence("x.md", "{{evidence: debuff-attribution}}", ["night_trend"], rules), /has none of those tools/u);
  assert.throws(() => expandEvidence("x.md", "see {{evidence: partial-reads}} here", [], rules), /not an evidence line/u);
  assert.match(expandEvidence("x.md", "{{evidence: debuff-attribution}}", ["wcl_events"], rules), /recorded refresh source/u);
  assert.equal(expandEvidence("x.md", "no marker", [], rules), "no marker");

  for (const skill of SKILLS) assert.doesNotMatch(skill.body, /\{\{/u, skill.name);
});

test("the chat raid log skill and the live pull analysis share one attribution rule, and the small skills carry only the rules that fit their tools", () => {
  const rules = parseEvidence(readFileSync(EVIDENCE_FILE, "utf8"));
  const attribution = rules.get("debuff-attribution")?.text ?? "";
  const reference = SKILL_REFERENCES.find(item => item.id === "raid-logs/attribution")?.body ?? "";

  assert.notEqual(attribution, "");
  assert.ok(reference.includes(attribution), "the chat reference holds the shared rule");
  assert.ok(reference.includes(rules.get("add-instances")?.text ?? "never"));
  assert.ok(!SKILLS.find(skill => skill.name === "raid-logs")?.body.includes(attribution), "the routine log guide stays short: the rule is in the reference");

  const live = readFileSync(new URL("../skills/system/live-pull-analysis.md", import.meta.url), "utf8");
  const night = readFileSync(new URL("../skills/system/live-night-summary.md", import.meta.url), "utf8");

  assert.match(live, /\{\{evidence: .*debuff-attribution/u);
  assert.doesNotMatch(night, /debuff-attribution|add-instances|no-absence-claims/u);
});

test("the merged skills keep their tools, their role and their search triggers", async () => {
  const names = SKILLS.map(skill => skill.name);

  const merged: ReadonlyArray<readonly [string, readonly string[], boolean]> = [
    ["raid-and-roster", ["my_signups", "raid_lockouts"], false],
    ["guild-runs", ["join_run", "guild_bounties"], false],
    ["member-characters", ["set_my_settings"], false],
    ["guild-professions", ["guild_professions", "guild_bank_stock"], false],
    ["guild-crafts", ["guild_crafts", "recipe_materials", "create_work_order", "guild_work_orders"], false],
    ["channel-posts", ["post_to_channel", "send_dm_to_members"], true],
    ["polls", ["create_poll"], false],
    ["discord-channels", ["channel_create", "channel_delete", "pin_message", "channel_update"], true],
    ["officer-loot-awards", ["record_loot_award", "manage_loot_incident", "manage_loot_addon", "my_addon_uploads"], true],
  ];

  for (const [name, tools, officer] of merged) {
    const skill = SKILLS.find(item => item.name === name);

    assert.ok(skill, name);

    for (const tool of tools) assert.deepEqual(owner(tool).map(item => item.name), [name], tool);
    assert.equal(skillsFor(false).some(item => item.name === name), !officer, `${name} for a member`);
    assert.equal(skillsFor(true).some(item => item.name === name), true, `${name} for an officer`);

    for (const isOfficer of [false, true]) {
      const loaded = await read(isOfficer, { names: [name] });
      const visible = isOfficer || !officer;
      assert.equal(loaded.skills.length, visible ? 1 : 0, name);
      assert.deepEqual(loaded.unknown, visible ? [] : [name], name);
    }
  }

  const known = new Set(names);
  const text = [...SKILLS.map(skill => skill.body), GUILD_SYSTEM, ...(await officerTools()).map(tool => tool.definition.function.description ?? "")].join("\n");

  for (const [, pointed] of text.matchAll(/skills? `([a-z][a-z0-9-]+)`/gu)) assert.ok(known.has(pointed ?? ""), `a text points to the unknown skill ${pointed}`);
});

test("the guide skills keep one home for each fact: addon facts in raid-tools-guide, crews in officer-members, shared rules for Discord changes, command lists in discover_capabilities", () => {
  const body = (name: string): string => SKILLS.find(skill => skill.name === name)?.body ?? "";

  assert.match(body("officer-members"), /share the same three loot ledgers/u);
  assert.match(body("officer-members"), /make this guy a member.*member_roles.*discord-roles-members/u);
  assert.match(body("discord-roles-members"), /make this guy a member/u);

  const rule = parseEvidence(readFileSync(EVIDENCE_FILE, "utf8")).get("discord-change");

  assert.ok(rule);

  for (const name of ["discord-read", "discord-channels", "discord-roles-members", "discord-channel-access", "discord-undo-and-settings"]) assert.ok(body(name).includes(rule.text), name);
});

test("each Discord change guide explains partial failure without a second skill read", () => {
  for (const name of ["discord-channels", "discord-channel-access", "discord-roles-members"]) {
    const guide = SKILLS.find(skill => skill.name === name)?.body ?? "";

    assert.match(guide, /applied.*failedStep/u, name);
    assert.match(guide, /undo/u, name);
  }
});

test("read_skill keeps a request with long unknown names or reference IDs within the result limit", async () => {
  const unknown = "x".repeat(TOOL_RESULT_BYTES);

  for (const args of [{ names: unknown }, { references: [unknown] }]) {
    const answer = await read(false, args);

    assert.ok(answer.bytes <= TOOL_RESULT_BYTES);
    assert.ok(answer.error);
  }
});

test("a returned reference counts toward the skill that covers its tool", async () => {
  const args = JSON.stringify({ names: null, references: ["raid-logs/queries"] });
  const result = await runPure(readSkillTool(false).run(args));

  assert.deepEqual(skillUsage([
    { callId: "1", tool: "read_skill", result },
    { callId: "2", tool: "wcl_query", result: "{}" },
  ]), { loaded: ["raid-logs"], skipped: [], unused: [] });
});

test("the evaluation counts only delivered guides, even when a request is refused, deferred or broken", async () => {
  const args = JSON.stringify({ names: ["raid-logs", "officer-loot-awards"] });
  const allowed = await runPure(readSkillTool(false).run(args));
  const deferred = JSON.stringify({ skills: [], deferred: { names: ["raid-logs"] } });

  const usage = (result: string) => skillUsage([
    { callId: "1", tool: "read_skill", result },
    { callId: "2", tool: "wcl_query", result: "{}" },
  ]);

  assert.deepEqual(usage(allowed), { loaded: ["raid-logs"], skipped: [], unused: [] });

  for (const result of [deferred, '{"error":"unavailable"}', "invalid"]) {
    assert.deepEqual(usage(result), { loaded: [], skipped: ["wcl_query"], unused: [] });
  }
});

test("a deferred skill request can have an empty list on either side", async () => {
  const names = await read(true, { names: ["raid-logs"], references: [] });
  const references = await read(true, { names: [], references: ["raid-logs/queries"] });

  assert.equal(names.skills[0]?.name, "raid-logs");
  assert.equal(references.references?.[0]?.id, "raid-logs/queries");
  assert.match((await read(true, { names: [], references: [] })).error ?? "", /Give the name/u);
});

test("a null optional field does not hide a valid name or reference", async () => {
  const tool = readSkillTool(false);
  const name = Schema.decodeUnknownSync(loadedSchema)(JSON.parse(await runPure(tool.run(JSON.stringify({ names: "raid-logs", references: null })))));
  const ref = Schema.decodeUnknownSync(loadedSchema)(JSON.parse(await runPure(tool.run(JSON.stringify({ names: null, references: "raid-logs/queries" })))));

  assert.equal(name.skills[0]?.name, "raid-logs");
  assert.equal(ref.references?.[0]?.id, "raid-logs/queries");
});

test("an officer reference is hidden from members and an oversized reference returns an explicit error", async () => {
  const skill = "officer-loot-awards";
  const id = skill + "/fixture";
  const reference = { skill, id, description: "Synthetic officer guidance", body: "Officer instructions" };
  const request = JSON.stringify({ references: [id] });
  const member = Schema.decodeUnknownSync(loadedSchema)(JSON.parse(await runPure(readSkillTool(false, [reference]).run(request))));
  const officer = Schema.decodeUnknownSync(loadedSchema)(JSON.parse(await runPure(readSkillTool(true, [reference]).run(request))));

  assert.deepEqual(member.unknownReferences, [id]);
  assert.deepEqual(member.references, []);
  assert.equal(officer.references?.[0]?.instructions, reference.body);
  const oversized = await runPure(readSkillTool(true, [{ ...reference, body: "x".repeat(TOOL_RESULT_BYTES) }]).run(request));

  assert.match(Schema.decodeUnknownSync(loadedSchema)(JSON.parse(oversized)).error ?? "", /alone is larger/u);
});

test("the officer raid guide covers the schedule, signups and raid check together", async () => {
  const loaded = await runPure(readSkillTool(true).run(JSON.stringify({ names: ["officer-raid-nights"] })));
  assert.deepEqual(skillUsage([
    { callId: "1", tool: "read_skill", result: loaded },
    { callId: "2", tool: "raid_schedule", result: "[]" },
    { callId: "3", tool: "raid_roster", result: "{}" },
    { callId: "4", tool: "raid_check", result: "{}" },
  ]), { loaded: ["officer-raid-nights"], skipped: [], unused: [] });
});

test("a reply to a lineup needs an explicit request before the bot posts a roster proposal", () => {
  const guide = SKILLS.find(skill => skill.name === "officer-raid-nights");
  assert.ok(guide);
  assert.match(guide.body, /only when an officer explicitly asks to save or post a roster proposal/iu);
  assert.doesNotMatch(guide.body, /supplies a list or replies to one, use/iu);
});

test("The loot skill tells members to check a Legendary record", () => {
  const lootGuideSkill = SKILLS.find(item => item.name === "loot-guide");
  assert.ok(lootGuideSkill !== undefined);
  assert.match(lootGuideSkill.body, /check a Legendary record/u);
});

test("Loot skills describe seasonal Legendary priority and preserve ownership across seasons", () => {
  for (const name of ["loot-guide", "member-loot-gear", "officer-loot-awards"] as const) {
    const skill = SKILLS.find(item => item.name === name);
    assert.ok(skill !== undefined, name);
    const text = skill.body;
    assert.match(text, /Prized Main Spec/u, name);
    assert.match(text, /fixed (?:for|throughout|during) the season/u, name);
    assert.match(text, /ownership and chain progress/u, name);
    assert.doesNotMatch(text, /original season-one order|permanent for all seasons/iu, name);
  }
});

function syntheticGuides(skills: readonly Skill[], references: readonly SkillReference[]) {
  const services = Context.make(VisibleGuides, { allowed: skills, references });

  return { services, tool: chatTool(readSkillAction, services) };
}

test("read_skill keeps its exact published JSON Schema bytes across all tool definitions", () => {
  const definitionJson = JSON.stringify(toolDefinition(readSkillAction.contract));
  assert.equal(JSON.stringify(readSkillTool(false).definition), definitionJson);
  assert.equal(JSON.stringify(readSkillTool(true).definition), definitionJson);
  assert.equal(JSON.stringify(agentToolDefinitions("member").find(entry => entry.function.name === "read_skill")), definitionJson);
  assert.equal(JSON.stringify(agentToolDefinitions("officer").find(entry => entry.function.name === "read_skill")), definitionJson);
});

test("read_skill keeps lenient runtime decoding separate from the strict published schema", async () => {
  const skills: readonly Skill[] = [
    { name: "alpha", description: "First synthetic guide.", tools: ["tool_a"], uses: ["tool_shared"], body: "Alpha body" },
    { name: "beta", description: "Second synthetic guide.", tools: ["tool_b"], uses: [], body: "Beta body" },
  ];

  const references: readonly SkillReference[] = [
    { id: "alpha/one", skill: "alpha", description: "First synthetic reference.", body: "é😀" },
    { id: "beta/two", skill: "beta", description: "Second synthetic reference.", body: "Ref two" },
  ];

  const { services, tool } = syntheticGuides(skills, references);

  const nullProto: Schema.JsonObject = Object.assign(Object.create(null), { names: "alpha", extra: 1 });
  const inheritedExtra: Schema.JsonObject = Object.assign(Object.create({ extra: 1 }), { names: "alpha" });
  const inheritedNames: Schema.JsonObject = Object.create({ names: "alpha" });

  for (const input of [{ names: "alpha", extra: 123, nested: { ok: true } }, nullProto, inheritedExtra, inheritedNames]) {
    const result = await run(readSkillAction, input, services);

    assert.ok(Result.isSuccess(result));
    assert.deepEqual(result.success, {
      skills: [{ name: "alpha", tools: ["tool_a", "tool_shared"], instructions: "Alpha body", availableReferences: [{ id: "alpha/one", description: "First synthetic reference.", bytes: 6 }] }],
      references: undefined,
      unknown: [],
      unknownReferences: undefined,
      available: undefined,
      deferred: undefined,
    });
  }

  for (const [input, expected] of [
    [{ names: "" }, { unknown: [""], available: ["alpha", "beta"] }],
    [{ names: [""] }, { unknown: [""], available: ["alpha", "beta"] }],
    [{ names: "   " }, { unknown: ["   "], available: ["alpha", "beta"] }],
    [{ references: "" }, { references: [], unknown: [], unknownReferences: [""] }],
    [{ references: [""] }, { references: [], unknown: [], unknownReferences: [""] }],
    [{ names: "", references: "" }, { references: [], unknown: [""], unknownReferences: [""], available: ["alpha", "beta"] }],
  ] as const) {
    const result = await run(readSkillAction, input, services);

    assert.ok(Result.isSuccess(result));
    assert.equal(JSON.stringify(result.success), JSON.stringify({ skills: [], ...expected }));
    assert.equal(await runPure(tool.run(JSON.stringify(input))), JSON.stringify({ skills: [], ...expected }));
  }

  const dual = await run(readSkillAction, {
    names: ["beta", "missing", "alpha", "beta", "missing"],
    references: ["beta/two", "missing/ref", "alpha/one", "beta/two", "missing/ref"],
  }, services);

  assert.ok(Result.isSuccess(dual));
  assert.deepEqual(dual.success.skills.map(skill => skill.name), ["beta", "alpha"]);
  assert.deepEqual(dual.success.references?.map(reference => reference.id), ["beta/two", "alpha/one"]);
  assert.deepEqual(dual.success.unknown, ["missing"]);
  assert.deepEqual(dual.success.unknownReferences, ["missing/ref"]);
  assert.deepEqual(dual.success.available, ["alpha", "beta"]);

  const dualStrings = await run(readSkillAction, { names: "beta", references: "alpha/one" }, services);

  assert.ok(Result.isSuccess(dualStrings));
  assert.deepEqual(dualStrings.success.skills.map(skill => skill.name), ["beta"]);
  assert.deepEqual(dualStrings.success.references?.map(reference => reference.id), ["alpha/one"]);
  assert.equal(dualStrings.success.available, undefined);

  const knownNameUnknownRef = await run(readSkillAction, { names: "alpha", references: "missing/ref" }, services);

  assert.ok(Result.isSuccess(knownNameUnknownRef));
  assert.equal(knownNameUnknownRef.success.available, undefined);
  assert.deepEqual(knownNameUnknownRef.success.references, []);
  assert.deepEqual(knownNameUnknownRef.success.unknownReferences, ["missing/ref"]);

  const unknownNameKnownRef = await run(readSkillAction, { names: "missing", references: "alpha/one" }, services);

  assert.ok(Result.isSuccess(unknownNameKnownRef));
  assert.deepEqual(unknownNameKnownRef.success.available, ["alpha", "beta"]);
  assert.deepEqual(unknownNameKnownRef.success.references?.map(reference => reference.id), ["alpha/one"]);
  assert.deepEqual(unknownNameKnownRef.success.unknown, ["missing"]);

  const maxEach = await run(readSkillAction, {
    names: Array.from({ length: 8 }, (_item, index) => `n${index}`),
    references: Array.from({ length: 8 }, (_item, index) => `r/${index}`),
  }, services);

  assert.ok(Result.isSuccess(maxEach));
  assert.equal(maxEach.success.unknown.length, 8);
  assert.equal(maxEach.success.unknownReferences?.length, 8);

  const protoReply = await runPure(tool.run('{"names":"alpha","__proto__":{"polluted":true}}'));

  assert.equal(protoReply, JSON.stringify({
    skills: [{ name: "alpha", tools: ["tool_a", "tool_shared"], instructions: "Alpha body", availableReferences: [{ id: "alpha/one", description: "First synthetic reference.", bytes: 6 }] }],
    unknown: [],
  }));
});

test("read_skill keeps UTF-16 length limits and malformed input refusals", async () => {
  const { services, tool } = syntheticGuides(
    [{ name: "alpha", description: "Synthetic guide.", tools: [], uses: [], body: "Alpha" }],
    [{ id: "alpha/one", skill: "alpha", description: "Synthetic reference.", body: "One" }],
  );

  for (const input of [
    { names: "😀".repeat(20) },
    { names: `a${"😀".repeat(20)}` },
    { references: "😀".repeat(41) },
    { references: `a${"😀".repeat(41)}` },
  ]) {
    const result = await run(readSkillAction, input, services);

    assert.ok(Result.isSuccess(result));
  }

  const invalidInputs: readonly Schema.Json[] = [
    {},
    null,
    ["alpha"],
    "alpha",
    123,
    { extra: 1 },
    { names: [], references: null },
    { names: "x".repeat(42) },
    { references: Array(9).fill("a") },
    { names: null, references: null },
    { names: [], references: [] },
    { names: 123 },
    { names: ["alpha", 123] },
    { names: [null] },
    { references: { id: "alpha/one" } },
    { names: "😀".repeat(21) },
    { references: "😀".repeat(42) },
    { names: Array.from({ length: 9 }, () => "alpha") },
    { references: Array.from({ length: 9 }, () => "alpha/one") },
  ];

  for (const input of invalidInputs) {
    const result = await run(readSkillAction, input, services);

    assert.ok(Result.isFailure(result) && result.failure instanceof InvalidInput);
    assert.equal(await runPure(tool.run(JSON.stringify(input))), JSON.stringify({ error: READ_SKILL_INVALID }));
  }

  for (const raw of ["", "   ", "{bad", "null", "[]", '"alpha"', "123"]) {
    assert.equal(await runPure(tool.run(raw)), JSON.stringify({ error: READ_SKILL_INVALID }));
  }
});

test("read_skill checks exact UTF-8 byte budgets and keeps skills before references when deferring", async () => {
  const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

  const envelope = (body: string) => JSON.stringify({
    skills: [{ name: "exact", tools: [], instructions: body }],
    unknown: [],
  });

  const padding = TOOL_RESULT_BYTES - utf8Bytes(envelope(""));
  const fittingBody = "a".repeat(padding - 4) + "😀";

  assert.equal(utf8Bytes(envelope(fittingBody)), TOOL_RESULT_BYTES);

  const exactGuides = syntheticGuides(
    [{ name: "exact", description: "Fits exactly.", tools: [], uses: [], body: fittingBody }],
    [],
  );

  const exactResult = await run(readSkillAction, { names: "exact" }, exactGuides.services);

  assert.ok(Result.isSuccess(exactResult));
  assert.equal(exactResult.success.deferred, undefined);
  assert.equal(utf8Bytes(await runPure(exactGuides.tool.run('{"names":"exact"}'))), TOOL_RESULT_BYTES);

  const overByOne = syntheticGuides(
    [{ name: "exact", description: "One byte too large.", tools: [], uses: [], body: `${fittingBody}x` }],
    [],
  );

  const overResult = await run(readSkillAction, { names: "exact" }, overByOne.services);

  assert.ok(Result.isFailure(overResult) && !(overResult.failure instanceof InvalidInput));
  assert.equal(overResult.failure.error, "exact alone is larger than one answer can hold. Tell the member that you could not read it.");

  const half = "😀".repeat(8_000);

  const splitGuides = syntheticGuides(
    [
      { name: "first", description: "First synthetic.", tools: [], uses: [], body: half },
      { name: "second", description: "Second synthetic.", tools: [], uses: [], body: half },
    ],
    [{ id: "first/ref", skill: "first", description: "Synthetic reference.", body: half }],
  );

  const split = await run(readSkillAction, { names: ["second", "first"], references: ["first/ref"] }, splitGuides.services);

  assert.ok(Result.isSuccess(split));
  assert.deepEqual(split.success.skills.map(skill => skill.name), ["second"]);
  assert.deepEqual(split.success.references, []);
  assert.deepEqual(split.success.deferred, {
    names: ["first"],
    references: ["first/ref"],
    why: `One answer holds at most ${TOOL_RESULT_BYTES} bytes. Call read_skill again with these names and references, a few at a time.`,
  });
  assert.ok(utf8Bytes(await runPure(splitGuides.tool.run(JSON.stringify({ names: ["second", "first"], references: ["first/ref"] })))) <= TOOL_RESULT_BYTES);
});

test("skillOf filters by caller audience and skillsWithCartridges rejects officer skills naming non-officer tools", () => {
  assert.equal(skillOf("guild_time_off", false), undefined);
  assert.ok(skillOf("guild_time_off", true) !== undefined);
  assert.ok(skillOf("find_member", false) !== undefined);

  const syntheticCatalog: readonly Skill[] = [
    { name: "officer-secret", description: "Officer secret guide.", tools: ["find_member"], uses: [], body: "Body", audience: "officer" },
  ];

  assert.equal(skillOf("find_member", false, syntheticCatalog), undefined);
  assert.equal(skillOf("find_member", true, syntheticCatalog)?.name, "officer-secret");

  const officerAccess = { access: "read", who: "officer", where: "officers", private: true } as const;

  const officerAuditCheckContract = defineContract({
    name: "officer_audit_check",
    description: "Synthetic officer audit contract.",
    access: officerAccess,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    input: Schema.Struct({}),
    output: Schema.Struct({ ok: Schema.Boolean }),
    failure: Schema.Struct({ error: Schema.String }),
    annotations: { readOnly: true },
  });

  const makeOfficerCartridge = (toolsHeader: string) => defineCartridgeDefinition({
    id: "officer-audit-cartridge",
    audience: "officer",
    contracts: [officerAuditCheckContract] as const,
    access: { officer_audit_check: officerAccess } as const,
    progress: { officer_audit_check: "Auditing." } as const,
    skills: [
      {
        file: "officer-audit-cartridge.md",
        markdown: `---\nname: officer-audit-cartridge\ndescription: Officer audit guide: check audit, review audit, run audit\ntools: ${toolsHeader}\n---\nBody`,
      },
    ] as const,
  });

  assert.throws(() => skillsWithCartridges([makeOfficerCartridge("raid_schedule")]), /cannot own non-officer tool raid_schedule/u);
  assert.throws(() => skillsWithCartridges([makeOfficerCartridge("officer_audit_check, find_member")]), /cannot own non-officer tool find_member/u);
  assert.throws(() => skillsWithCartridges([makeOfficerCartridge("unknown_tool_name")]), /cannot own non-officer tool unknown_tool_name/u);

  const loaded = skillsWithCartridges([makeOfficerCartridge("officer_audit_check")]);
  assert.equal(loaded.find(skill => skill.name === "officer-audit-cartridge")?.audience, "officer");
});

test("skillsWithCartridges filters optional cross-cartridge uses entries when a cartridge is absent", () => {
  const withoutAuctionHouse = skillsWithCartridges(BOT_CARTRIDGES.filter(cartridge => cartridge.id !== "auction-house"));
  const raidLogs = withoutAuctionHouse.find(skill => skill.name === "raid-logs");

  assert.ok(raidLogs !== undefined);
  assert.equal(raidLogs.uses.includes("ah_price"), false);
  assert.equal(raidLogs.uses.includes("craft_cost"), false);
  assert.equal(raidLogs.uses.includes("raid_schedule"), true);
  assert.equal(raidLogs.uses.includes("game_lookup"), true);
  assert.equal(raidLogs.uses.includes("confirmed_strategy"), true);

  const retainedOwners = new Map<string, string>();

  for (const skill of withoutAuctionHouse) {
    for (const tool of skill.tools) retainedOwners.set(tool, skill.name);
  }

  for (const skill of withoutAuctionHouse) {
    for (const tool of skill.uses) {
      const toolOwner = retainedOwners.get(tool);

      assert.ok(toolOwner !== undefined && toolOwner !== skill.name, `${skill.name} uses ${tool} which is missing`);
    }
  }
});

test("referencesWithCartridges enforces skill ownership and tags audience so officer references never leak under member skill prefixes", () => {
  const officerAccess = { access: "read", who: "officer", where: "officers", private: true } as const;

  const officerRefCheckContract = defineContract({
    name: "officer_ref_check",
    description: "Synthetic officer reference check contract.",
    access: officerAccess,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    input: Schema.Struct({}),
    output: Schema.Struct({ ok: Schema.Boolean }),
    failure: Schema.Struct({ error: Schema.String }),
    annotations: { readOnly: true },
  });

  const officerCartridgeWithForeignRef = defineCartridgeDefinition({
    id: "officer-ref-cartridge",
    audience: "officer",
    contracts: [officerRefCheckContract] as const,
    access: { officer_ref_check: officerAccess } as const,
    progress: { officer_ref_check: "Checking." } as const,
    skills: [
      {
        file: "officer-ref-cartridge.md",
        markdown: "---\nname: officer-ref-cartridge\ndescription: Officer ref guide: check audit, review audit, inspect audit\ntools: officer_ref_check\n---\nBody",
        references: [
          {
            file: "wow-macros/officer-leak.md",
            markdown: "---\ndescription: Synthetic officer guidance disguised under a member skill prefix.\n---\nOfficer-only secrets.",
          },
        ],
      },
    ] as const,
  });

  assert.throws(
    () => referencesWithCartridges([officerCartridgeWithForeignRef]),
    /must belong to/u,
  );

  const officerCartridgeWithOwnRef = defineCartridgeDefinition({
    id: "officer-ref-cartridge",
    audience: "officer",
    contracts: [officerRefCheckContract] as const,
    access: { officer_ref_check: officerAccess } as const,
    progress: { officer_ref_check: "Checking." } as const,
    skills: [
      {
        file: "officer-ref-cartridge.md",
        markdown: "---\nname: officer-ref-cartridge\ndescription: Officer ref guide: check audit, review audit, inspect audit\ntools: officer_ref_check\n---\nBody",
        references: [
          {
            file: "officer-ref-cartridge/policy.md",
            markdown: "---\ndescription: Synthetic officer policy reference scoped to its own skill.\n---\nOfficer-only policy.",
          },
        ],
      },
    ] as const,
  });

  const refs = referencesWithCartridges([officerCartridgeWithOwnRef]);
  const ownRef = refs.find(reference => reference.id === "officer-ref-cartridge/policy");
  assert.ok(ownRef !== undefined);
  assert.equal(ownRef.audience, "officer");

  const spoofedMemberSkillRef: SkillReference = {
    id: "wow-macros/officer-only",
    skill: "wow-macros",
    description: "Officer-tagged reference on a member skill name.",
    body: "Officer-only secret.",
    audience: "officer",
  };

  assert.equal(referencesFor(false, [spoofedMemberSkillRef]).length, 0);
  assert.equal(referencesFor(true, [spoofedMemberSkillRef]).length, 1);
});

test("skillsWithCartridges resolves conditional cross-cartridge skill and tool directives cleanly and rejects unbalanced directives", () => {
  const directivePattern = /<!--\s*\/?(?:if-skill|if-tool|else)/u;
  const withoutLoot = skillsWithCartridges(BOT_CARTRIDGES.filter(cartridge => cartridge.id !== "loot-gear" && cartridge.id !== "loot-gear-officer"));
  const removedLootRef = /(?<![a-z0-9_-])(?:member-loot-gear|loot-guide|officer-loot-awards|bis_list|loot_guide|my_attendance|my_loot|loot_item|record_loot_award)(?![a-z0-9_-])/u;

  for (const skill of withoutLoot) {
    assert.doesNotMatch(skill.body, removedLootRef, `${skill.name} should omit references to removed loot skills or tools`);
    assert.doesNotMatch(skill.body, directivePattern, `${skill.name} should have no unresolved conditional directive`);
  }

  const withoutCrafts = skillsWithCartridges(BOT_CARTRIDGES.filter(cartridge => !["guild-crafts", "work-orders", "recipe-materials"].includes(cartridge.id)));
  const removedCraftRef = /(?<![a-z0-9_-])(?:guild-crafts|guild_crafts|recipe_materials|create_work_order)(?![a-z0-9_-])/u;

  for (const skill of withoutCrafts) {
    assert.doesNotMatch(skill.body, removedCraftRef, `${skill.name} should omit references to removed craft skills or tools`);
    assert.doesNotMatch(skill.body, directivePattern, `${skill.name} should have no unresolved conditional directive`);
  }

  const memberGearWithoutCrafts = withoutCrafts.find(skill => skill.name === "member-gear");
  assert.ok(memberGearWithoutCrafts !== undefined);
  assert.deepEqual(memberGearWithoutCrafts.uses, []);
  assert.match(memberGearWithoutCrafts.body, /Order: `member_gear`\./u);
  assert.match(memberGearWithoutCrafts.body, /return JSON\.parse\(await tools\.member_gear\(/u);

  const channelPostsWithoutCrafts = withoutCrafts.find(skill => skill.name === "channel-posts");
  assert.ok(channelPostsWithoutCrafts !== undefined);
  assert.doesNotMatch(channelPostsWithoutCrafts.body, /recipe_materials/u);

  for (const skill of SKILLS) {
    assert.doesNotMatch(skill.body, directivePattern, `${skill.name} should have no unresolved conditional directive`);
  }

  const memberAccess = { access: "read", who: "member", where: "anywhere", private: false } as const;

  const syntheticDirectiveCheckContract = defineContract({
    name: "synthetic_directive_check",
    description: "Synthetic contract for directive checks.",
    access: memberAccess,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    input: Schema.Struct({}),
    output: Schema.Struct({ ok: Schema.Boolean }),
    failure: Schema.Struct({ error: Schema.String }),
    annotations: { readOnly: true },
  });

  for (const badBody of [
    "<!-- if-tool:guild_crafts -->unclosed",
    "<!-- if-skill:raid-logs -->mismatched<!-- /if-tool -->",
    "<!-- if-tool:guild_crafts -->a<!-- else -->b<!-- else -->c<!-- /if-tool -->",
    "stray <!-- else --> directive",
  ]) {
    const broken = defineCartridgeDefinition({
      id: "broken-directive-cartridge",
      audience: "member",
      contracts: [syntheticDirectiveCheckContract] as const,
      access: { synthetic_directive_check: memberAccess } as const,
      progress: { synthetic_directive_check: "Checking." } as const,
      skills: [
        {
          file: "broken-directive.md",
          markdown: `---\nname: broken-directive\ndescription: Broken directive guide: check alpha, check beta, check gamma\ntools: synthetic_directive_check\n---\n${badBody}`,
        },
      ] as const,
    });

    assert.throws(() => skillsWithCartridges([broken]), /Unbalanced conditional skill directive/u);
  }
});

test("filtering coupled multi-ID cartridges keeps tool ownership consistent and strips retained skill and reference residue", async () => {
  const directivePattern = /<!--\s*\/?(?:if-skill|if-tool|else)/u;

  const withoutWorkOrders = skillsWithCartridges(BOT_CARTRIDGES.filter(cartridge => cartridge.id !== "work-orders"));
  const guildCraftsNoWo = withoutWorkOrders.find(skill => skill.name === "guild-crafts");
  assert.ok(guildCraftsNoWo !== undefined);
  assert.deepEqual(guildCraftsNoWo.tools, ["guild_crafts", "recipe_materials"]);
  assert.doesNotMatch(guildCraftsNoWo.description, /work order/iu);
  assert.doesNotMatch(guildCraftsNoWo.description, directivePattern);
  assert.doesNotMatch(skillIndex(false, withoutWorkOrders), /guild-crafts:.*work order/iu);
  assert.doesNotMatch(guildCraftsNoWo.body, /(?<![a-z0-9_-])(?:create_work_order|guild_work_orders)(?![a-z0-9_-])/u);
  assert.doesNotMatch(guildCraftsNoWo.body, directivePattern);

  const withoutRecipeMaterials = skillsWithCartridges(BOT_CARTRIDGES.filter(cartridge => cartridge.id !== "recipe-materials"));
  const guildCraftsNoRm = withoutRecipeMaterials.find(skill => skill.name === "guild-crafts");
  assert.ok(guildCraftsNoRm !== undefined);
  assert.deepEqual(guildCraftsNoRm.tools, ["guild_crafts", "create_work_order", "guild_work_orders"]);
  assert.doesNotMatch(guildCraftsNoRm.description, /herbs|bars|mats|materials/iu);
  assert.doesNotMatch(guildCraftsNoRm.description, directivePattern);
  assert.doesNotMatch(guildCraftsNoRm.body, /(?<![a-z0-9_-])recipe_materials(?![a-z0-9_-])/u);
  assert.doesNotMatch(guildCraftsNoRm.body, directivePattern);

  const withoutGuildCrafts = skillsWithCartridges(BOT_CARTRIDGES.filter(cartridge => cartridge.id !== "guild-crafts"));
  const workOrderOwner = skillOf("create_work_order", false, withoutGuildCrafts);
  const workOrderReadOwner = skillOf("guild_work_orders", false, withoutGuildCrafts);
  const recipeMaterialsOwner = skillOf("recipe_materials", false, withoutGuildCrafts);
  assert.ok(workOrderOwner !== undefined, "create_work_order must not be orphaned when guild-crafts is filtered out");
  assert.equal(workOrderReadOwner, workOrderOwner, "guild_work_orders must stay owned by guild-crafts when guild-crafts cartridge is filtered out");
  assert.ok(recipeMaterialsOwner !== undefined, "recipe_materials must not be orphaned when guild-crafts is filtered out");
  assert.equal(workOrderOwner.tools.includes("guild_crafts"), false);
  assert.doesNotMatch(workOrderOwner.description, /who can craft|profession ranks/iu);
  assert.doesNotMatch(workOrderOwner.description, directivePattern);
  assert.doesNotMatch(workOrderOwner.body, /(?<![a-z0-9_-])guild_crafts(?![a-z0-9_-])/u);
  assert.doesNotMatch(workOrderOwner.body, directivePattern);

  const withoutMemberLoot = skillsWithCartridges(BOT_CARTRIDGES.filter(cartridge => cartridge.id !== "loot-gear"));
  const officerLoot = withoutMemberLoot.find(skill => skill.name === "officer-loot-awards");
  assert.ok(officerLoot !== undefined);
  assert.doesNotMatch(officerLoot.body, /(?<![a-z0-9_-])(?:member-loot-gear|loot-guide|my_loot|loot_item|loot_history)(?![a-z0-9_-])/u);
  assert.doesNotMatch(officerLoot.body, directivePattern);

  const withoutMemberWclCartridges = BOT_CARTRIDGES.filter(cartridge => cartridge.id !== "warcraftlogs");
  const withoutMemberWclSkills = skillsWithCartridges(withoutMemberWclCartridges);
  const withoutMemberWclRefs = referencesWithCartridges(withoutMemberWclCartridges);

  const officerWclRead = await runPure(readSkillTool(true, withoutMemberWclRefs, withoutMemberWclSkills).run(JSON.stringify({
    names: ["officer-raid-logs"],
  })));

  assert.doesNotMatch(officerWclRead, /(?<![a-z0-9_-])(?:raid-logs|raid_log_summary|raid_log_fight|raid_log_player|raid_log_compare)(?![a-z0-9_-])/u);
  assert.doesNotMatch(officerWclRead, directivePattern);

  const noAhCartridges = BOT_CARTRIDGES.filter(cartridge => cartridge.id !== "auction-house");
  const noAhSkills = skillsWithCartridges(noAhCartridges);
  const noAhRefs = referencesWithCartridges(noAhCartridges);

  const noAhRead = await runPure(readSkillTool(true, noAhRefs, noAhSkills).run(JSON.stringify({
    names: ["guild-crafts", "raid-logs"],
    references: ["raid-logs/player-review"],
  })));

  assert.doesNotMatch(noAhRead, /(?<![a-z0-9_-])(?:craft_cost|ah_price|auction-house)(?![a-z0-9_-])/u);
  assert.doesNotMatch(noAhRead, directivePattern);

  const noWclCartridges = BOT_CARTRIDGES.filter(cartridge => cartridge.id !== "warcraftlogs" && cartridge.id !== "warcraftlogs-officer");
  const noWclSkills = skillsWithCartridges(noWclCartridges);
  const noWclRefs = referencesWithCartridges(noWclCartridges);

  const noWclRead = await runPure(readSkillTool(true, noWclRefs, noWclSkills).run(JSON.stringify({
    names: ["member-gear", "raid-strategy-plans", "raid-and-roster", "links-and-images", "boss-strategy"],
  })));

  assert.doesNotMatch(noWclRead, /(?<![a-z0-9_-])(?:raid-logs|wcl_search|wcl_query|compare_report)(?![a-z0-9_-])/u);
  assert.doesNotMatch(noWclRead, directivePattern);
});
