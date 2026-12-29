import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildGameDataSource, parseCsvTable } from "../scripts/build-game-data.ts";

test("parseCsvTable decodes RFC 4180 quoted cells, doubled quotes, multiline fields, CRLF and BOM", () => {
  const csv = "\uFEFFID,Name_lang,Note\r\n1,\"Arcane, \"\"Mastery\"\"\",\"line 1\r\nline 2\"\r\n\r\n2,Frostbolt,Plain\n";
  const rows = parseCsvTable(csv, "SpellName");

  assert.deepEqual(rows, [
    { ID: "1", Name_lang: 'Arcane, "Mastery"', Note: "line 1\r\nline 2" },
    { ID: "2", Name_lang: "Frostbolt", Note: "Plain" },
  ]);

  assert.throws(() => parseCsvTable("ID,Name_lang\n", "Empty"), /Empty\.csv has no rows/u);
});

test("buildGameDataSource compiles synthetic DB2 CSV files with quoted descriptions into expected output", t => {
  const directory = mkdtempSync(join(tmpdir(), "tiger-build-game-data-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const writeTable = (name: string, content: string): void => {
    writeFileSync(join(directory, `${name}.csv`), content, "utf8");
  };

  writeTable("SpellName", "ID,Name_lang\r\n100,\"Arcane \"\"Surge\"\"\"\r\n200,Crusader\r\n");
  writeTable("Spell", "ID,Description_lang\r\n100,\"Increases damage by $s1% for $d.\r\nStacks once.\"\r\n200,Heals.\r\n");
  writeTable("SpellEffect", "SpellID,DifficultyID,EffectIndex,EffectBasePointsF\r\n100,0,0,15\r\n200,0,0,100\r\n");
  writeTable("SpellMisc", "SpellID,DifficultyID,DurationIndex\r\n100,0,5\r\n");
  writeTable("SpellDuration", "ID,Duration\r\n5,12000\r\n");
  writeTable("TraitDefinition", "ID,SpellID,OverrideName_lang,OverrideDescription_lang\r\n10,100,,\r\n");
  writeTable("TraitDefinitionEffectPoints", "TraitDefinitionID,EffectIndex,OperationType,CurveID\r\n10,0,0,50\r\n");
  writeTable("CurvePoint", "CurveID,Pos_0,Pos_1\r\n50,1,15\r\n");
  writeTable("SkillLine", "ID,DisplayName_lang\r\n237,Arcane\r\n");
  writeTable("SkillLineXTraitTree", "SkillLineID,TraitTreeID\r\n237,99\r\n");
  writeTable("TraitNode", "ID,TraitTreeID\r\n1,99\r\n");
  writeTable("TraitNodeEntry", "ID,TraitDefinitionID,MaxRanks\r\n7,10,1\r\n");
  writeTable("TraitNodeXTraitNodeEntry", "TraitNodeID,TraitNodeEntryID\r\n1,7\r\n");
  writeTable("SpellItemEnchantment", "ID,Name_lang,Effect_0,EffectArg_0,EffectPointsMin_0\r\n1900,\"+$k1 Spell Power\",5,0,30\r\n");

  const built = buildGameDataSource(directory, "1.15.8.65000");

  assert.equal(built.talentCount, 1);
  assert.equal(built.enchantCount, 1);
  assert.match(built.source, /https:\/\/wago\.tools\/db2\/<Table>\/csv\?build=1\.15\.8\.65000/u);
  const talentJson = /export const TALENT_ROWS = (".*");/u.exec(built.source)?.[1];
  const enchantJson = /export const ENCHANT_ROWS = (".*");/u.exec(built.source)?.[1];
  assert.ok(talentJson !== undefined && enchantJson !== undefined);
  assert.deepEqual(JSON.parse(JSON.parse(talentJson)), {
    "7": ['Arcane "Surge"', 100, 1, "Mage", "Increases damage by 15% for 12 sec. Stacks once.", []],
  });
  assert.deepEqual(JSON.parse(JSON.parse(enchantJson)), { "1900": "+30 Spell Power" });
});
