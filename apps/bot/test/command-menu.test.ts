import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { capabilityDiscoveryTool } from "../src/agent-discovery.ts";
import { AGENT_TOOLS, rolesOf } from "../src/agent-tool-registry.ts";
import { autocompleteRequest, autocompleteSchema, handleAutocomplete, raidChoiceLabel } from "../src/autocomplete.ts";
import { CommandList } from "../src/capabilities/command-definition.ts";
import { discordReadActions } from "../src/capabilities/discord-reads.ts";
import { discoverCapabilitiesContract, toolSummary } from "../src/capabilities/discovery.ts";
import { commandComponentSchema, commandDispatcher, commandEnvelopeSchema, normalizeCommandComponent } from "../src/command-dispatch.ts";
import { routeCommand } from "../src/command-routes.ts";
import type { CommandInput } from "../src/command-context.ts";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import {
  DISCORD_BOOLEAN_OPTION_TYPE,
  DISCORD_CHANNEL_OPTION_TYPE,
  DISCORD_CHAT_INPUT_COMMAND_TYPE,
  DISCORD_INTEGER_OPTION_TYPE,
  DISCORD_ROLE_OPTION_TYPE,
  DISCORD_STRING_OPTION_TYPE,
  DISCORD_SUBCOMMAND_GROUP_TYPE,
  DISCORD_SUBCOMMAND_TYPE,
  DISCORD_USER_OPTION_TYPE,
} from "../src/capabilities/command-types.ts";
import { handleRaidCommand } from "../src/raid-commands.ts";
import { handleLootRecordsCommand } from "../src/loot-records-commands.ts";
import { unreadDiscord } from "./unread-discord.ts";
import { specChoice } from "../src/member-commands.ts";
import { rankChangeMessage } from "../src/rank-notice.ts";
import { run, runPure } from "./run-effect.ts";

const NOW = "2026-09-23T12:00:00.000Z";

function fakeDb(rows: readonly object[]): D1Database {
  const statement: D1PreparedStatement = {
    bind: () => statement,
    run: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }),
    // SAFETY: each test passes rows in the shape its query reads.
    first: async <T extends object>() => (rows[0] ?? null) as T | null,
    // SAFETY: as above, the rows match the query under test.
    all: async <T extends object>() => ({ results: [...rows] as T[] }),
  };

  return { prepare: () => statement };
}

function input(path: readonly [string, ...string[]], values: Record<string, string> = {}): CommandInput {
  return { id: "1", actorId: "300000000000000001", token: "t", channelId: null, name: path[0], path, values: new Map(Object.entries(values)), users: {} };
}

function inputAt(menu: string): CommandInput {
  const [first = menu, ...rest] = menu.split(" ");

  return input([first, ...rest]);
}

test("a spec brings its raid role, and feral asks which role", () => {
  assert.deepEqual(specChoice("warlock", "Destruction"), { spec: "destruction", role: "ranged" });
  assert.deepEqual(specChoice("shaman", "enhancement"), { spec: "enhancement", role: "melee" });
  assert.deepEqual(specChoice("druid", "feral (tank)"), { spec: "feral", role: "tank" });
  assert.deepEqual(specChoice("druid", "feral melee"), { spec: "feral", role: "melee" });
  assert.match(JSON.stringify(specChoice("druid", "feral")), /can tank or fight in melee/u);
  assert.match(JSON.stringify(specChoice("mage", "shadow")), /Pick a Mage spec: Arcane, Fire, Frost/u);
  assert.deepEqual(specChoice("paladin", "holy (tank)"), { spec: "holy", role: "healer" });
});

test("menu commands reach the handler paths, with renames and defaults", async () => {
  const db = fakeDb([{ id: 7 }]);

  assert.deepEqual((await run(db, routeCommand(input(["raid", "plan"], { boss: "Kaz'rogal" }), NOW))).path, ["prep", "boss"]);
  assert.deepEqual((await run(db, routeCommand(input(["raid", "plan"]), NOW))).path, ["prep", "show"]);

  const assign = await run(db, routeCommand(input(["officer", "raid", "assign"], { boss: "Azgalor", duty: "interrupt 2" }), NOW));

  assert.equal(assign.name, "assign");
  assert.equal(assign.values.get("role"), "interrupt 2");
  assert.equal(assign.values.has("duty"), false);

  const attendance = await run(db, routeCommand(input(["officer", "raid", "attendance"], { status: "present" }), NOW));

  assert.deepEqual(attendance.path, ["raid", "attendance"]);
  assert.equal(attendance.values.has("raid"), false, "an omitted raid stays omitted for the officer write handler");

  const chosen = await run(db, routeCommand(input(["officer", "raid", "attendance"], { raid: "3" }), NOW));

  assert.equal(chosen.values.get("raid"), "3", "a chosen raid is kept");

  const readLog = await run(db, routeCommand(input(["raid", "log"]), NOW));

  assert.deepEqual(readLog.path, ["wcl", "show"]);
  assert.equal(readLog.values.get("raid"), "7", "read-only /raid log keeps the latest started raid default");

  const create = await run(db, routeCommand(input(["officer", "raid", "create"], { date: "2026-12-13" }), NOW));

  assert.equal(create.values.get("type"), "raid");

  const unchanged = input(["away"], { when: "next Tuesday" });

  assert.equal(await run(db, routeCommand(unchanged, NOW)), unchanged);
});

function leafPaths(): string[] {
  const paths: string[] = [];

  function walk(prefix: string, options: readonly { readonly type: number; readonly name: string; readonly options?: readonly unknown[] | undefined }[]): void {
    const nested = options.filter(option => option.type === 1 || option.type === 2);

    if (nested.length === 0) paths.push(prefix);

    for (const option of nested) walk(`${prefix} ${option.name}`, decodeCommandOptions(option.options ?? []));
  }

  for (const command of COMMAND_DEFINITIONS) {
    const options = "options" in command ? decodeCommandOptions(command.options) : [];

    walk(command.name, options);
  }

  return paths;
}

const UNROUTED = new Set(["away", "ah", "events create", "events browse", "craft order"]);

test("every action of the menu reaches a handler, and no route points at a missing action", async () => {
  const db = fakeDb([{ id: 7 }]);
  const leaves = leafPaths();

  assert.ok(leaves.length > 40, "the whole tree is walked");

  for (const leaf of leaves) {
    const routed = await run(db, routeCommand(inputAt(leaf), NOW));

    if (UNROUTED.has(leaf)) assert.deepEqual(routed.path, leaf.split(" "), `${leaf} keeps its own path`);
    else assert.notDeepEqual(routed.path, leaf.split(" "), `${leaf} has a route to its handler`);
  }

  const known = new Set(leaves);

  for (const route of ["raid signup", "me settings", "me profile", "loot item", "loot bis", "officer members rank", "officer server access", "officer professions post"]) {
    assert.ok(known.has(route), `${route} is in the menu`);
  }

  for (const route of ["loot gear add", "loot gear remove", "loot gear show", "officer loot candidates"]) assert.equal(known.has(route), false, `${route} is retired`);
});

test("must fail: the rank and duty notices name only commands that are in the menu", () => {
  const leaves = leafPaths();
  const known = new Set([...leaves, ...leaves.map(leaf => leaf.split(" ")[0] ?? "")]);
  const ranks = ["officer", "raider", "trial", "reserve", "member"] as const;
  const duties = ["raid_lead", "tank_lead", "healing_lead", "recruitment", "loot", "logistics"];

  for (const rank of ranks) {
    for (const command of rankChangeMessage(rank, duties).matchAll(/`\/([a-z][a-z ]*[a-z])`/gu)) {
      assert.ok(known.has(command[1] ?? ""), `the ${rank} notice names /${command[1] ?? ""}, which is not in the menu`);
    }
  }
});

test("each member action reaches the same handler as before", async () => {
  const db = fakeDb([{ id: 7 }]);

  const expected: readonly (readonly [string, readonly string[]])[] = [
    ["raid signup", ["signup", "add"]],
    ["raid withdraw", ["signup", "withdraw"]],
    ["raid schedule", ["schedule"]],
    ["raid roster", ["roster", "show"]],
    ["raid ready", ["ready"]],
    ["me profile", ["profile"]],
    ["me legendary", ["legendary", "member"]],
    ["me settings", ["profile"]],
    ["me character set", ["character", "set"]],
    ["me character main", ["character", "main"]],
    ["me character remove", ["character", "remove"]],
    ["me professions", ["professions"]],
    ["loot legendary", ["legendary", "list"]],
    ["loot me", ["qm", "me"]],
    ["loot item", ["qm", "item"]],
    ["loot why", ["qm", "why"]],
    ["loot standings", ["qm", "standings"]],
    ["loot history", ["qm", "history"]],
    ["loot prized", ["qm", "published"]],
    ["loot guide", ["qm", "guide"]],
    ["loot bis", ["gear", "bis"]],
    ["officer loot legendary", ["legendary", "officer"]],
    ["officer raid seats", ["seats"]],
    ["officer events create", ["event", "create"]],
    ["officer events launcher", ["dungeon", "launcher"]],
    ["officer members rank", ["rank", "set"]],
    ["officer members crew", ["crew"]],
    ["officer members trial", ["review", "trial"]],
    ["officer members funnel", ["funnel"]],
    ["officer members survey", ["survey"]],
    ["officer members bounty-board", ["bounty"]],
    ["officer professions report", ["professions", "report"]],
    ["officer professions preview", ["professions", "preview"]],
    ["officer professions post", ["professions", "announce"]],
    ["officer server access", ["discord", "access"]],
    ["officer server role-create", ["discord", "role-create"]],
  ];

  for (const [menu, handler] of expected) {
    const routed = await run(db, routeCommand(inputAt(menu), NOW));

    assert.deepEqual(routed.path, handler, menu);
    assert.equal(routed.name, handler[0], menu);
  }
});

interface TypedOption {
  readonly type: number;
  readonly name: string;
  readonly value?: string | number;
  readonly focused?: boolean;
  readonly options?: readonly TypedOption[];
}

function autocompleteEnvelope(options: readonly TypedOption[], name = "me", actorId = "300000000000000001"): typeof autocompleteSchema.Type {
  return decodeAutocomplete({
    id: "500000000000000001", type: 4, application_id: "100000000000000001", guild_id: "200000000000000001",
    member: { user: { id: actorId } },
    data: { name, options },
  });
}

test("autocomplete finds the focused option inside a subcommand", () => {
  const request = autocompleteRequest(autocompleteEnvelope([{ type: 2, name: "character", options: [{ type: 1, name: "set", options: [
    { type: 3, name: "class", value: "druid" },
    { type: 3, name: "spec", value: "Fer", focused: true },
  ] }] }]));

  assert.deepEqual(request?.path, ["me", "character", "set"]);
  assert.equal(request?.option, "spec");
  assert.equal(request?.query, "fer");
  assert.equal(request?.values.get("class"), "druid");
});

const decodeCommandOptions = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ type: Schema.Finite, name: Schema.String, options: Schema.optional(Schema.Array(Schema.Unknown)) })));

const decodeChoices = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(8), data: Schema.Struct({ choices: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) }) }));

const decodeNumericChoices = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(8), data: Schema.Struct({ choices: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.Int })) }) }));

const decodeAutocomplete = Schema.decodeUnknownSync(autocompleteSchema);

const decodeCommandEnvelope = Schema.decodeUnknownSync(commandEnvelopeSchema);

const decodeCommandEnvelopeOption = Schema.decodeUnknownOption(commandEnvelopeSchema);

const decodeCommandComponent = Schema.decodeUnknownSync(commandComponentSchema);

const decodeCommandComponentOption = Schema.decodeUnknownOption(commandComponentSchema);

async function choicesFor(options: readonly TypedOption[], db: D1Database): Promise<readonly { readonly name: string; readonly value: string }[]> {
  const response = await run(db, handleAutocomplete(autocompleteEnvelope(options), NOW));

  return decodeChoices(await response.json()).data.choices;
}

test("autocomplete suggests specs by class, time zones, and raids by day", async () => {
  const specs = await choicesFor([{ type: 2, name: "character", options: [{ type: 1, name: "set", options: [{ type: 3, name: "class", value: "druid" }, { type: 3, name: "spec", value: "", focused: true }] }] }], fakeDb([]));

  assert.deepEqual(specs.map(spec => spec.value), ["balance", "feral (tank)", "feral (melee)", "restoration"]);

  const zones = await choicesFor([{ type: 1, name: "settings", options: [{ type: 3, name: "timezone", value: "chic", focused: true }] }], fakeDb([]));

  assert.deepEqual(zones[0], { name: "America/Chicago", value: "America/Chicago" });

  const raids = await choicesFor([{ type: 1, name: "signup", options: [{ type: 3, name: "raid", value: "hyj", focused: true }] }], fakeDb([
    { id: 4, starts_at: "2026-12-14T02:00:00.000Z", title: "Hyjal Summit" },
    { id: 5, starts_at: "2026-12-17T02:00:00.000Z", title: "Black Temple" },
  ]));

  assert.deepEqual(raids, [{ name: raidChoiceLabel("2026-12-14T02:00:00.000Z", "Hyjal Summit", 4), value: "4" }]);
  assert.match(raids[0]?.name ?? "", /^Sun, Dec 13 · 8:00 PM · #4 Hyjal Summit$/u);
});

test("the name box of /me character set suggests the member's own characters", async () => {
  const names = await choicesFor([{ type: 2, name: "character", options: [{ type: 1, name: "set", options: [{ type: 3, name: "name", value: "bra", focused: true }] }] }], fakeDb([
    { name: "Bramwell Möss", class: "rogue", spec: "assassination", is_main: 1 },
  ]));

  assert.deepEqual(names, [{ name: "Bramwell Möss · Assassination Rogue · Main", value: "Bramwell Möss" }]);
});

test("the incident command lists the latest award copies, and the value is the key of the copy", async () => {
  const awards = [
    { slot_key: "Creature-0-1:1", raid_id: 2, starts_at: "2026-09-22T01:00:00.000Z", item_name: "Bulwark Shield", boss: "Anetheron", winner_name: "Zephyr Stone", state: "delivered" },
    { slot_key: "Creature-0-1:2", raid_id: 2, starts_at: "2026-09-22T01:00:00.000Z", item_name: "Bulwark Shield", boss: "Anetheron", winner_name: null, state: "unclaimed" },
  ];

  const all = await choicesFor([{ type: 2, name: "loot", options: [{ type: 1, name: "incident", options: [{ type: 3, name: "copy", value: "", focused: true }] }] }], fakeDb(awards));

  assert.deepEqual(all, [
    { name: "Bulwark Shield · Anetheron · Zephyr Stone · Mon, Sep 21", value: "Creature-0-1:1" },
    { name: "Bulwark Shield · Anetheron · nobody (unclaimed) · Mon, Sep 21", value: "Creature-0-1:2" },
  ]);

  const typed = await choicesFor([{ type: 2, name: "loot", options: [{ type: 1, name: "incident", options: [{ type: 3, name: "copy", value: "nobody", focused: true }] }] }], fakeDb(awards));

  assert.deepEqual(typed.map(({ value }) => value), ["Creature-0-1:2"]);
});

test("a failed lookup offers no suggestions instead of an error", async () => {
  const broken: D1Database = { prepare: () => { throw new Error("database down"); } };
  const choices = await choicesFor([{ type: 1, name: "signup", options: [{ type: 3, name: "character", value: "", focused: true }] }], broken);

  assert.deepEqual(choices, []);
});

function recordingDb(rows: readonly object[], seen: string[]): D1Database {
  const base = fakeDb(rows);

  return {
    prepare: (sql: string) => {
      seen.push(sql);

      return base.prepare(sql);
    },
  };
}

test("item suggestions treat percent and underscore as literal characters", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('300000000000000010', 'Officer', 'officer', '[]', ?)").run(NOW);
  database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key, version) VALUES ('bis-protection', 'Approved protection list', 'upload', 'members', 'gear/bis-protection.md', 1)").run();
  database.prepare("INSERT INTO bis_lists (id, class, spec, phase, version, status, kb_doc_id, approved_by, created_at) VALUES (1, 'Warrior', 'Protection', 'hyjal', 1, 'approved', 'bis-protection', ?, ?)").run("300000000000000010", NOW);
  database.prepare("INSERT INTO bis_items (list_id, slot, rank, item_id, item_name, item_url, source) VALUES (1, 'shield', 1, NULL, 'Bulwark of the Ancient Kings', 'https://example.test/bulwark', 'Rage Winterchill')").run();

  for (const query of ["%", "_", "Kings"]) {
    const input = autocompleteEnvelope([{ type: 1, name: "item", options: [{ type: 3, name: "item", value: query, focused: true }] }], "loot");
    const choices = decodeChoices(await (await run(d1, handleAutocomplete(input, NOW))).json()).data.choices;
    assert.equal(choices.length, query === "Kings" ? 1 : 0);
  }
});

test("/loot bis suggests approved specs, and item options suggest items from the approved lists, never a gear plan", async () => {
  const bis: string[] = [];
  const specs = decodeChoices(await (await run(recordingDb([{ class: "paladin", spec: "holy" }], bis), handleAutocomplete(autocompleteEnvelope([{ type: 1, name: "bis", options: [{ type: 3, name: "spec", value: "hol", focused: true }] }], "loot"), NOW))).json()).data.choices;
  const items: string[] = [];

  assert.deepEqual(specs.map(spec => spec.value), ["paladin:holy"]);
  assert.ok(bis.some(sql => sql.includes("bis_lists")));

  const anyItem = await run(recordingDb([{ item_name: "Tier Helm" }], items), handleAutocomplete(autocompleteEnvelope([{ type: 1, name: "item", options: [{ type: 3, name: "item", value: "", focused: true }] }], "loot"), NOW));

  assert.equal(decodeChoices(await anyItem.json()).data.choices[0]?.value, "Tier Helm");
  assert.ok(items.some(sql => sql.includes("bis_items")), "items come from the approved lists");
  assert.ok(items.every(sql => !sql.includes("wishlists")), "no gear plan is read");
});

test("Legendary raid suggestions keep numeric IDs, match by ID or title, and keep held raids officer-only", async () => {

  for (const query of ["42", 42, "black", ""]) {
    const raid: TypedOption = { type: DISCORD_INTEGER_OPTION_TYPE, name: "raid", value: query, focused: true };
    const list: TypedOption = { type: DISCORD_SUBCOMMAND_TYPE, name: "legendary", options: [raid] };

    for (const envelope of [autocompleteEnvelope([list], "loot"), autocompleteEnvelope([{ type: DISCORD_SUBCOMMAND_GROUP_TYPE, name: "loot", options: [list] }], "officer")]) {
      const db = fakeDb([{ id: 42, starts_at: NOW, title: "Black Temple" }, { id: 99, starts_at: NOW, title: "Hyjal Summit" }]);
      const response = await run(db, handleAutocomplete(envelope, NOW));
      const parsed = decodeNumericChoices(await response.json()).data.choices;

      if (query === "") {
        assert.deepEqual(parsed.map(item => item.value), [42, 99]);
      } else {
        assert.deepEqual(parsed, [{ name: raidChoiceLabel(NOW, "Black Temple", 42), value: 42 }]);
      }
    }
  }

  const logResponse = await run(
    fakeDb([{ id: 42, starts_at: NOW, title: "Black Temple" }]),
    handleAutocomplete(
      autocompleteEnvelope([{ type: DISCORD_SUBCOMMAND_TYPE, name: "log", options: [{ type: DISCORD_STRING_OPTION_TYPE, name: "raid", value: "black", focused: true }] }], "raid"),
      NOW,
    ),
  );

  assert.deepEqual(decodeChoices(await logResponse.json()).data.choices, [{ name: raidChoiceLabel(NOW, "Black Temple", 42), value: "42" }]);

  const { database, d1 } = openMigratedDatabase();

  try {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[\"loot\"]', ?), (?, 'Raider', 'raider', '[]', ?)")
      .run("300000000000000010", NOW, "300000000000000011", NOW);
    database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title, held_until) VALUES (10, '2026-09-20T01:00:00.000Z', '2026-09-20T03:00:00.000Z', 'Hyjal', 25, 'done', 'Public Hyjal', NULL), (11, '2026-09-21T01:00:00.000Z', '2026-09-21T03:00:00.000Z', 'Temple', 25, 'done', 'Held Temple', '2026-09-25T00:00:00.000Z')").run();

    const listOption: TypedOption = { type: DISCORD_SUBCOMMAND_TYPE, name: "legendary", options: [{ type: DISCORD_INTEGER_OPTION_TYPE, name: "raid", value: "", focused: true }] };
    const officerGroup: TypedOption = { type: DISCORD_SUBCOMMAND_GROUP_TYPE, name: "loot", options: [listOption] };

    const memberLoot = decodeNumericChoices(await (await run(d1, handleAutocomplete(autocompleteEnvelope([listOption], "loot", "300000000000000010"), NOW))).json()).data.choices;
    assert.deepEqual(memberLoot.map(item => item.value), [10], "member /loot legendary hides held raids even for an officer actor");

    const memberOfficerPath = decodeNumericChoices(await (await run(d1, handleAutocomplete(autocompleteEnvelope([officerGroup], "officer", "300000000000000011"), NOW))).json()).data.choices;
    assert.deepEqual(memberOfficerPath.map(item => item.value), [10], "non-officer cannot see held raids via /officer loot legendary");

    const officerPath = decodeNumericChoices(await (await run(d1, handleAutocomplete(autocompleteEnvelope([officerGroup], "officer", "300000000000000010"), NOW))).json()).data.choices;
    assert.deepEqual(officerPath.map(item => item.value), [11, 10], "officer sees held raids newest first on /officer loot legendary");
  } finally {
    database.close();
  }
});

test("officer routes preserve an omitted raid", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  const officer = "300000000000000010";
  const raider = "300000000000000011";

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[\"raid_lead\"]', ?), (?, 'Raider', 'raider', '[]', ?)")
    .run(officer, NOW, raider, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Blade', 'Runner', 'Rogue', 'Combat', 'melee', 1)").run(raider);
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, held_until) VALUES
      (10, '2026-09-20T01:00:00.000Z', '2026-09-20T03:00:00.000Z', 'Hyjal Summit', 'Hyjal Summit', 20, 'done', NULL),
      (11, '2026-09-22T01:00:00.000Z', '2026-09-22T03:00:00.000Z', 'Karazhan', 'Karazhan', 10, 'done', NULL)
  `).run();
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (11, ?, 1, 'in', ?)").run(raider, NOW);

  for (const [menu, expectedPath] of [
    [["officer", "raid", "attendance"], ["raid", "attendance"]],
    [["officer", "raid", "log"], ["wcl", "link"]],
    [["officer", "raid", "bench"], ["records", "bench"]],
  ] as const) {
    const routed = await run(d1, routeCommand(input(menu), NOW));

    assert.deepEqual(routed.path, expectedPath);
    assert.equal(routed.values.has("raid"), false);
  }

  const env = {
    DB: d1,
    FORM_SECRET: "synthetic-menu-secret-over-32-characters",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_RAID_CHANNEL_ID: "300000000000000003",
    DISCORD_BOT_TOKEN: "test",
    JOBS: { async send() {} },
  };

  const attendanceInput = await run(d1, routeCommand({ id: "800000000000000001", actorId: officer, token: "t", channelId: null, name: "officer", path: ["officer", "raid", "attendance"], values: new Map([["member", raider], ["status", "present"]]), users: {} }, NOW));
  const attendanceRes = await run(env, handleRaidCommand(attendanceInput, { env, transport: unreadDiscord, now: NOW }));

  assert.match(await attendanceRes?.text() ?? "", /Attendance saved/u);
  assert.equal(database.prepare("SELECT raid_id FROM attendance WHERE member_id = ?").get(raider)?.["raid_id"], 11);

  const benchInput = await run(d1, routeCommand({ id: "800000000000000002", actorId: officer, token: "t", channelId: null, name: "officer", path: ["officer", "raid", "bench"], values: new Map<string, string | number | boolean>([["member", raider], ["to", 90]]), users: {} }, NOW));
  const benchRes = await run(env, handleLootRecordsCommand(benchInput, { now: NOW }));

  assert.match(await benchRes?.text() ?? "", /Bench saved/u);
  assert.equal(database.prepare("SELECT raid_id FROM raid_bench_marks WHERE member_id = ?").get(raider)?.["raid_id"], 11);

  for (const subcommand of ["attendance", "bench"] as const) {
    const envelope = autocompleteEnvelope([
      { type: DISCORD_SUBCOMMAND_GROUP_TYPE, name: "raid", options: [{ type: DISCORD_SUBCOMMAND_TYPE, name: subcommand, options: [{ type: DISCORD_STRING_OPTION_TYPE, name: "raid", value: "", focused: true }] }] },
    ], "officer", officer);

    const choices = decodeChoices(await (await run(d1, handleAutocomplete(envelope, NOW))).json()).data.choices;

    assert.deepEqual(choices.map(item => item.value), ["11", "10"]);
    assert.match(choices[0]?.name ?? "", /#11/u);
    assert.match(choices[1]?.name ?? "", /#10/u);
  }
});

const ACTOR_ID = "300000000000000001";

const CHANNEL_ID = "400000000000000001";

const ROLE_ID = "500000000000000001";

const BASE_INTERACTION = {
  id: "100000000000000001",
  application_id: "200000000000000001",
  token: "test-token",
  user: { id: ACTOR_ID },
} as const;

function slashEnvelope(data: (typeof commandEnvelopeSchema.Encoded)["data"], overrides?: { readonly user?: undefined }) {
  return decodeCommandEnvelope({
    ...BASE_INTERACTION,
    ...overrides,
    type: 2,
    data,
  });
}

test("commands.ts exports exact Discord type codes and preserves registration bytes", () => {
  assert.deepEqual(
    {
      chatInput: DISCORD_CHAT_INPUT_COMMAND_TYPE,
      subcommand: DISCORD_SUBCOMMAND_TYPE,
      subcommandGroup: DISCORD_SUBCOMMAND_GROUP_TYPE,
      string: DISCORD_STRING_OPTION_TYPE,
      integer: DISCORD_INTEGER_OPTION_TYPE,
      boolean: DISCORD_BOOLEAN_OPTION_TYPE,
      user: DISCORD_USER_OPTION_TYPE,
      channel: DISCORD_CHANNEL_OPTION_TYPE,
      role: DISCORD_ROLE_OPTION_TYPE,
    },
    {
      chatInput: 1,
      subcommand: 1,
      subcommandGroup: 2,
      string: 3,
      integer: 4,
      boolean: 5,
      user: 6,
      channel: 7,
      role: 8,
    },
  );

  const decoded = Schema.decodeUnknownSync(CommandList)(COMMAND_DEFINITIONS);

  assert.equal(JSON.stringify(decoded), JSON.stringify(COMMAND_DEFINITIONS));

  const badOption = structuredClone(COMMAND_DEFINITIONS);
  const away = badOption.find(command => command.name === "away");

  assert.ok(away && "options" in away);
  Object.assign(away.options[0], { type: 99 });
  assert.throws(() => Schema.decodeUnknownSync(CommandList)(badOption), { name: "SchemaError" });

  const badIntegerAutocomplete = structuredClone(COMMAND_DEFINITIONS);
  const loot = badIntegerAutocomplete.find(command => command.name === "loot");
  assert.ok(loot && "options" in loot);
  const legendary = loot.options.find(option => option.name === "legendary");
  assert.ok(legendary && "options" in legendary && legendary.options);
  const raidOption = legendary.options.find(option => option.name === "raid");
  assert.ok(raidOption && "autocomplete" in raidOption);
  assert.equal(raidOption.autocomplete, true);
  Object.assign(raidOption, { autocomplete: "yes" });
  assert.throws(() => Schema.decodeUnknownSync(CommandList)(badIntegerAutocomplete), { name: "SchemaError" });

  const excessIntegerField = structuredClone(COMMAND_DEFINITIONS);
  const officer = excessIntegerField.find(command => command.name === "officer");
  assert.ok(officer && "options" in officer);
  const officerLoot = officer.options.find(option => option.name === "loot");
  assert.ok(officerLoot && "options" in officerLoot);
  const officerLegendary = officerLoot.options.find(option => option.name === "legendary");
  assert.ok(officerLegendary && "options" in officerLegendary && officerLegendary.options);
  const officerRaid = officerLegendary.options.find(option => option.name === "raid");
  assert.ok(officerRaid);
  Object.assign(officerRaid, { internal: true });
  assert.throws(() => Schema.decodeUnknownSync(CommandList)(excessIntegerField), { name: "SchemaError" });
});

test("capability discovery preserves integer autocomplete, keeps list_channels intact at 80 chars, and enforces member vs officer scope", async () => {
  const listChannels = discordReadActions.find(action => action.contract.name === "list_channels");
  assert.ok(listChannels);
  assert.match(toolSummary(listChannels.contract.description), /IDs, types and parent category IDs/u);
  assert.equal(toolSummary(listChannels.contract.description).length <= 80, true);
  assert.equal(toolSummary("x".repeat(200)).length, 80);

  const syntheticTools = (officer: boolean): readonly ReadOnlyTextTool[] => {
    const entries = Object.entries(AGENT_TOOLS).filter(([, access]) => officer || access.who === "member");

    return entries.map(([name]) => {
      const description = Match.value(name).pipe(
        Match.when("list_channels", () => listChannels.contract.description),
        Match.when("discover_capabilities", () => discoverCapabilitiesContract.description),
        Match.orElse(() => `Run ${name.replaceAll("_", " ")}.`),
      );

      return {
        definition: { type: "function", function: { name, description, parameters: { type: "object", properties: {} } } },
        run: () => Effect.succeed("unexpected"),
      };
    });
  };

  const memberRaw = await runPure(capabilityDiscoveryTool({ holds: rolesOf("member"), dm: true }, () => syntheticTools(false)).run("{}"));
  const officerRaw = await runPure(capabilityDiscoveryTool({ holds: rolesOf("gm"), dm: true }, () => syntheticTools(true)).run("{}"));
  const decode = Schema.decodeUnknownSync(discoverCapabilitiesContract.output);
  const memberCatalog = decode(JSON.parse(memberRaw));
  const officerCatalog = decode(JSON.parse(officerRaw));

  assert.equal(memberCatalog.commands.some(command => command.name === "officer"), false);
  assert.equal(JSON.stringify(officerCatalog.commands), JSON.stringify(COMMAND_DEFINITIONS));
  assert.ok(officerCatalog.tools.every(tool => tool.description.length <= 80));
  assert.ok(new TextEncoder().encode(officerRaw).length < 50_000, `officer catalog is ${new TextEncoder().encode(officerRaw).length} bytes`);
});

test("command registration loads without Effect in a fresh process", () => {
  const commands = new URL("../src/commands.ts", import.meta.url);

  execFileSync(process.execPath, ["--input-type=module", "--eval", String.raw`
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";

    registerHooks({
      resolve(specifier, context, next) {
        assert.doesNotMatch(specifier, /^effect(?:\/|$)|command-definition\.ts$/u);
        return next(specifier, context);
      },
    });

    await import(process.argv[1]);
  `, commands.href]);
});

test("commandDispatcher accepts valid leaf, subcommand, and group options across all primitive types", async () => {
  const received: CommandInput[] = [];

  const dispatch = commandDispatcher<Record<string, never>>(async command => {
    received.push(command);

    return new Response("ok");
  });

  const ah = await dispatch(slashEnvelope({
    type: 1,
    name: "ah",
    options: [
      { type: 3, name: "item", value: "Flask of the Titans" },
      { type: 3, name: "mode", value: "craft" },
      { type: 4, name: "count", value: 5 },
    ],
  }), {});

  assert.equal(ah?.status, 200);
  assert.deepEqual(received.at(-1)?.path, ["ah"]);
  assert.deepEqual([...received.at(-1)?.values ?? []], [["item", "Flask of the Titans"], ["mode", "craft"], ["count", 5]]);

  const standings = await dispatch(slashEnvelope({
    name: "loot",
    options: [{ type: 1, name: "standings", options: [{ type: 3, name: "ledger", value: "prized" }] }],
  }), {});

  assert.equal(standings?.status, 200);
  assert.deepEqual(received.at(-1)?.path, ["loot", "standings"]);
  assert.deepEqual([...received.at(-1)?.values ?? []], [["ledger", "prized"]]);

  const bench = await dispatch(slashEnvelope({
    name: "officer",
    options: [{
      type: 2,
      name: "raid",
      options: [{
        type: 1,
        name: "bench",
        options: [
          { type: 6, name: "member", value: ACTOR_ID },
          { type: 4, name: "from", value: 0 },
          { type: 4, name: "to", value: 120 },
          { type: 5, name: "remove", value: true },
          { type: 3, name: "raid", value: "7" },
        ],
      }],
    }],
    resolved: { users: { [ACTOR_ID]: { id: ACTOR_ID, username: "raider" } } },
  }), {});

  assert.equal(bench?.status, 200);
  assert.deepEqual(received.at(-1)?.path, ["officer", "raid", "bench"]);
  assert.deepEqual([...received.at(-1)?.values ?? []], [["member", ACTOR_ID], ["from", 0], ["to", 120], ["remove", true], ["raid", "7"]]);
  assert.deepEqual(received.at(-1)?.users, { [ACTOR_ID]: { id: ACTOR_ID, username: "raider" } });

  const access = await dispatch(slashEnvelope({
    name: "officer",
    options: [{
      type: 2,
      name: "server",
      options: [{
        type: 1,
        name: "access",
        options: [
          { type: 7, name: "channel", value: CHANNEL_ID },
          { type: 8, name: "role", value: ROLE_ID },
          { type: 3, name: "level", value: "see" },
        ],
      }],
    }],
  }), {});

  assert.equal(access?.status, 200);
  assert.deepEqual(received.at(-1)?.path, ["officer", "server", "access"]);
  assert.deepEqual([...received.at(-1)?.values ?? []], [["channel", CHANNEL_ID], ["role", ROLE_ID], ["level", "see"]]);

  const legendaryList = await dispatch(slashEnvelope({
    name: "loot",
    options: [{ type: 1, name: "legendary", options: [{ type: 4, name: "raid", value: 42 }, { type: 4, name: "page", value: 2 }] }],
  }), {});

  assert.equal(legendaryList?.status, 200);
  assert.deepEqual(received.at(-1)?.path, ["loot", "legendary"]);
  assert.deepEqual([...received.at(-1)?.values ?? []], [["raid", 42], ["page", 2]]);

  const legendaryOfficer = await dispatch(slashEnvelope({
    name: "officer",
    options: [{
      type: 2,
      name: "loot",
      options: [{
        type: 1,
        name: "legendary",
        options: [
          { type: 3, name: "action", value: "writer_lost" },
          { type: 4, name: "raid", value: 42 },
          { type: 3, name: "install", value: "install-1234567890" },
          { type: 3, name: "reason", value: "Lost saved data" },
        ],
      }],
    }],
  }), {});

  assert.equal(legendaryOfficer?.status, 200);
  assert.deepEqual(received.at(-1)?.path, ["officer", "loot", "legendary"]);
  assert.equal(received.at(-1)?.values.get("raid"), 42);
});

test("commandDispatcher strictly rejects invalid branches, primitive mismatches, bounds, duplicates, and missing fields", async () => {
  let calls = 0;

  const dispatch = commandDispatcher<Record<string, never>>(async () => {
    calls += 1;

    return new Response("ok");
  });

  const rejectedCases: readonly { readonly label: string; readonly envelope: typeof commandEnvelopeSchema.Type }[] = [
    { label: "missing actor", envelope: slashEnvelope({ name: "away" }, { user: undefined }) },
    { label: "string over max_length", envelope: slashEnvelope({ name: "away", options: [{ type: 3, name: "when", value: "x".repeat(501) }] }) },
    { label: "string choice not listed", envelope: slashEnvelope({ name: "loot", options: [{ type: 1, name: "standings", options: [{ type: 3, name: "ledger", value: "unknown" }] }] }) },
    { label: "integer below min_value", envelope: slashEnvelope({ name: "ah", options: [{ type: 3, name: "item", value: "Flask" }, { type: 4, name: "count", value: 0 }] }) },
    { label: "integer above max_value", envelope: slashEnvelope({ name: "ah", options: [{ type: 3, name: "item", value: "Flask" }, { type: 4, name: "count", value: 1_001 }] }) },
    { label: "wrong type for integer", envelope: slashEnvelope({ name: "ah", options: [{ type: 3, name: "item", value: "Flask" }, { type: 3, name: "count", value: "5" }] }) },
    { label: "wrong type for boolean", envelope: slashEnvelope({ name: "officer", options: [{ type: 2, name: "raid", options: [{ type: 1, name: "bench", options: [{ type: 6, name: "member", value: ACTOR_ID }, { type: 3, name: "remove", value: "true" }] }] }] }) },
    { label: "channel snowflake given for user option", envelope: slashEnvelope({ name: "officer", options: [{ type: 2, name: "raid", options: [{ type: 1, name: "bench", options: [{ type: 7, name: "member", value: CHANNEL_ID }] }] }] }) },
    { label: "user snowflake given for channel option", envelope: slashEnvelope({ name: "officer", options: [{ type: 2, name: "server", options: [{ type: 1, name: "access", options: [{ type: 6, name: "channel", value: ACTOR_ID }, { type: 8, name: "role", value: ROLE_ID }, { type: 3, name: "level", value: "see" }] }] }] }) },
    { label: "channel snowflake given for role option", envelope: slashEnvelope({ name: "officer", options: [{ type: 2, name: "server", options: [{ type: 1, name: "access", options: [{ type: 7, name: "channel", value: CHANNEL_ID }, { type: 7, name: "role", value: CHANNEL_ID }, { type: 3, name: "level", value: "see" }] }] }] }) },
    { label: "missing branch on branched command", envelope: slashEnvelope({ name: "raid" }) },
    { label: "primitive option where branch required", envelope: slashEnvelope({ name: "raid", options: [{ type: 3, name: "signup", value: "yes" }] }) },
    { label: "multiple branches supplied", envelope: slashEnvelope({ name: "raid", options: [{ type: 1, name: "signup" }, { type: 1, name: "schedule" }] }) },
    { label: "group type supplied for subcommand", envelope: slashEnvelope({ name: "raid", options: [{ type: 2, name: "signup", options: [{ type: 1, name: "inner" }] }] }) },
    { label: "subcommand type supplied for group", envelope: slashEnvelope({ name: "officer", options: [{ type: 1, name: "server" }] }) },
    { label: "unknown subcommand name", envelope: slashEnvelope({ name: "raid", options: [{ type: 1, name: "missing" }] }) },
    { label: "branch option where primitives expected", envelope: slashEnvelope({ name: "away", options: [{ type: 1, name: "when" }] }) },
    { label: "unknown primitive option name", envelope: slashEnvelope({ name: "away", options: [{ type: 3, name: "extra", value: "x" }] }) },
    { label: "duplicate primitive option", envelope: slashEnvelope({ name: "raid", options: [{ type: 1, name: "note", options: [{ type: 3, name: "text", value: "a" }, { type: 3, name: "text", value: "b" }] }] }) },
    { label: "missing required primitive option", envelope: slashEnvelope({ name: "raid", options: [{ type: 1, name: "note", options: [] }] }) },
    { label: "string given for Legendary integer raid option", envelope: slashEnvelope({ name: "loot", options: [{ type: 1, name: "legendary", options: [{ type: 3, name: "raid", value: "42" }] }] }) },
    { label: "zero given for Legendary raid option below min_value", envelope: slashEnvelope({ name: "loot", options: [{ type: 1, name: "legendary", options: [{ type: 4, name: "raid", value: 0 }] }] }) },
    { label: "unknown Legendary action choice", envelope: slashEnvelope({ name: "me", options: [{ type: 1, name: "legendary", options: [{ type: 3, name: "action", value: "activate" }] }] }) },
  ];

  for (const { label, envelope } of rejectedCases) {
    assert.equal(await dispatch(envelope, {}), null, label);
  }

  assert.equal(calls, 0, "no rejected envelope calls the handler");
});

test("envelope and component schemas keep interaction, component, and option codes separate", () => {
  assert.equal(Option.isSome(decodeCommandEnvelopeOption({ ...BASE_INTERACTION, type: 2, data: { type: 4, name: "launch" } })), true);
  assert.equal(Option.isSome(decodeCommandEnvelopeOption({ ...BASE_INTERACTION, type: 3, data: { name: "away" } })), false);
  assert.equal(Option.isSome(decodeCommandEnvelopeOption({ ...BASE_INTERACTION, type: 2, data: { name: "away", options: [{ type: 3, name: "when", value: "soon", extra: true }] } })), false);
  assert.equal(Option.isSome(decodeCommandEnvelopeOption({ ...BASE_INTERACTION, type: 2, data: { name: "raid", options: [{ type: 1, name: "signup", extra: true }] } })), false);

  const component = decodeCommandComponent({
    ...BASE_INTERACTION,
    type: 3,
    data: { custom_id: "tiger-team:command:test:pick", values: ["a", "b"] },
  });

  assert.deepEqual(normalizeCommandComponent(component)?.selectedValues, ["a", "b"]);
  assert.equal(normalizeCommandComponent(decodeCommandComponent({
    ...BASE_INTERACTION,
    user: undefined,
    type: 3,
    data: { custom_id: "tiger-team:command:test:pick" },
  })), null);
  assert.equal(Option.isSome(decodeCommandComponentOption({
    ...BASE_INTERACTION,
    type: 2,
    data: { custom_id: "tiger-team:command:test:pick" },
  })), false);
});
