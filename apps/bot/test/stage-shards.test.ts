import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import * as shards from "./stage-shards.ts";
import { SHARDS, STEP_SPECS, parseShard, specOf, stepsOf, type Shard } from "./stage-shards.ts";

const decodeShardList = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const PARTS = SHARDS.filter((shard) => shard !== "all");

const names = (shard: Shard) => stepsOf(shard).map((spec) => spec.name);

test("the shards together run exactly the steps of the whole run, in the same order", () => {
  const union = new Set(PARTS.flatMap(names));

  assert.deepEqual([...union].sort(), names("all").slice().sort());
  assert.deepEqual(names("all"), STEP_SPECS.map((spec) => spec.name));
});

test("only the stage start and the seed run in more than one shard", () => {
  const shared = STEP_SPECS.filter((spec) => spec.shards.length > 1);

  assert.deepEqual(shared.map((spec) => [spec.name, spec.shards]), [[shards.READY, PARTS], [shards.SEEDED, PARTS]]);
});

test("step names are unique and every step is in a shard", () => {
  assert.equal(new Set(STEP_SPECS.map((spec) => spec.name)).size, STEP_SPECS.length);

  for (const spec of STEP_SPECS) assert.ok(spec.shards.length > 0, spec.name);
});

test("every need of a step is an earlier step of the same shard", () => {
  for (const shard of SHARDS) {
    const seen = new Set<string>();

    for (const spec of stepsOf(shard)) {
      for (const need of spec.needs) assert.ok(seen.has(need), `${shard}: "${spec.name}" needs "${need}", which does not run before it`);
      seen.add(spec.name);
    }
  }
});

test("an unset or empty shard is the whole run; a known name is itself; any other value is refused", () => {
  assert.equal(parseShard(undefined), "all");
  assert.equal(parseShard(""), "all");

  for (const shard of SHARDS) assert.equal(parseShard(shard), shard);

  for (const bad of ["Mentions", "GUILD", "mention", "guilds", "none", " all", "all,guild", "0"]) {
    assert.throws(() => parseShard(bad), /E2E_SHARD refused/u, bad);
  }
});

test("a step name outside the list is refused, not skipped", () => {
  assert.throws(() => specOf("a step nobody listed"), /Unknown end-to-end step/u);
  assert.equal(specOf(shards.COMMANDS).needs[0], shards.SEEDED);
});

test("CI runs every shard", () => {
  const workflow = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");

  assert.match(workflow, /^ +shard: \$\{\{ fromJSON\(needs\.design\.outputs\.e2e_shards\) \}\}$/mu);

  const fullScope = execFileSync("python3", ["-I", ".github/scripts/ci_scope.py", "--full"], {
    cwd: new URL("../../../", import.meta.url),
    encoding: "utf8",
  });

  const line = fullScope.split("\n").find(entry => entry.startsWith("e2e_shards="));

  assert.ok(line, "ci_scope.py --full emits e2e_shards");
  assert.deepEqual(decodeShardList(JSON.parse(line.slice("e2e_shards=".length))), [...PARTS, "adoption"]);
});

test("the run registers each listed step once", () => {
  const source = readFileSync(new URL("./stage.e2e.ts", import.meta.url), "utf8");
  const registered = [...source.matchAll(/^(?:if \(runsStep\(shard, [A-Z_]+\)\) )?(?:step|test)\(([A-Z_]+)[,)]/gmu)].map((match) => match[1]);
  const constants = [...readFileSync(new URL("./stage-shards.ts", import.meta.url), "utf8").matchAll(/^export const ([A-Z_]+) = "/gmu)].map((match) => match[1]);

  assert.equal(new Set(registered).size, registered.length, "no step is registered twice");
  assert.deepEqual(registered.slice().sort(), constants.slice().sort());
  assert.equal(registered.length, STEP_SPECS.length);
});
