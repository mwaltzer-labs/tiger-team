import * as Effect from "effect/Effect";
import { Csv } from "effect/encoding";
import * as Stream from "effect/Stream";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const OUTPUT = fileURLToPath(new URL("../src/game-data.ts", import.meta.url));

const CLASS_OF_SKILL_LINE = new Map([
  ["237", { owner: "Mage", line: "Arcane" }], ["574", { owner: "Druid", line: "Balance" }], ["50", { owner: "Hunter", line: "Beast Mastery" }],
  ["184", { owner: "Paladin", line: "Retribution" }], ["613", { owner: "Priest", line: "Discipline" }], ["38", { owner: "Rogue", line: "Combat" }],
  ["373", { owner: "Shaman", line: "Enhancement" }], ["354", { owner: "Warlock", line: "Demonology" }], ["26", { owner: "Warrior", line: "Arms" }],
]);

type Row = Readonly<Record<string, string>>;

export function parseCsvTable(text: string, name: string): readonly Row[] {
  const rows = Effect.runSync(
    Stream.make(text).pipe(
      Stream.pipeThroughChannel(Csv.decodeString({ headers: true, ignoreEmptyLines: true })),
      Stream.runCollect,
    ),
  );

  if (rows.length === 0) throw new Error(`${name}.csv has no rows`);

  return rows;
}

export interface BuiltGameData {
  readonly source: string;
  readonly talentCount: number;
  readonly enchantCount: number;
}

export function buildGameDataSource(directory: string, build: string): BuiltGameData {
  function table(name: string): readonly Row[] {
    return parseCsvTable(readFileSync(join(directory, `${name}.csv`), "utf8"), name);
  }

  const by = (rows: readonly Row[], key: string): Map<string, Row> => new Map(rows.map(row => [row[key] ?? "", row]));

  function grouped(rows: readonly Row[], key: string): Map<string, Row[]> {
    const groups = new Map<string, Row[]>();

    for (const row of rows) {
      const id = row[key] ?? "";
      const group = groups.get(id);

      if (group === undefined) groups.set(id, [row]);
      else group.push(row);
    }

    return groups;
  }

  const base = (name: string): readonly Row[] => table(name).filter(row => (row["DifficultyID"] ?? "0") === "0");

  const spellNames = by(table("SpellName"), "ID");

  const spellTexts = by(table("Spell"), "ID");

  const effects = grouped(base("SpellEffect"), "SpellID");

  const spellMisc = by(base("SpellMisc"), "SpellID");

  const durations = by(table("SpellDuration"), "ID");

  const definitions = by(table("TraitDefinition"), "ID");

  const pointRows = grouped(table("TraitDefinitionEffectPoints"), "TraitDefinitionID");

  const curvePoints = grouped(table("CurvePoint"), "CurveID");

  interface Talent {
    readonly spell: string;
    readonly definition: string;
    readonly max: number;
  }

  function pointsAt(talent: Talent, spell: string, effect: number, rank: number): number | null {
    const own = spell === talent.spell;
    const curves = own ? pointRows.get(talent.definition) ?? [] : [];
    const curve = curves.find(row => Number(row["EffectIndex"]) === effect);

    if (curve !== undefined) {
      if (curve["OperationType"] !== "0") return null;
      const point = curvePoints.get(curve["CurveID"] ?? "")?.find(row => Number(row["Pos_0"]) === rank);

      return point === undefined ? null : Number(point["Pos_1"]) || null;
    }

    if (own && talent.max > 1 && curves.length === 0) return null;

    return spellPoints(spell, effect);
  }

  function spellPoints(spell: string, effect: number): number | null {
    const row = effects.get(spell)?.find(item => Number(item["EffectIndex"]) === effect);

    return row === undefined ? null : Number(row["EffectBasePointsF"]) || null;
  }

  const shown = (value: number): string => String(Math.round(value * 100) / 100);

  function durationOf(spell: string): string | null {
    const milliseconds = Number(durations.get(spellMisc.get(spell)?.["DurationIndex"] ?? "")?.["Duration"] ?? 0);

    if (milliseconds <= 0) return null;

    return milliseconds >= 60_000 && milliseconds % 60_000 === 0 ? `${shown(milliseconds / 60_000)} min` : `${shown(milliseconds / 1_000)} sec`;
  }

  function compute(expression: string): number | null {
    const tokens = expression.match(/\d+(?:\.\d+)?|[-+*/()]/gu) ?? [];
    let at = 0;

    if (tokens.join("") !== expression.replaceAll(" ", "")) return null;

    const factor = (): number => {
      const token = tokens[at++];

      if (token === "-") return -factor();

      if (token !== "(") return Number(token ?? Number.NaN);
      const inner = sum();

      at += 1;

      return inner;
    };

    const product = (): number => {
      let value = factor();

      while (tokens[at] === "*" || tokens[at] === "/") value = tokens[at++] === "*" ? value * factor() : value / factor();

      return value;
    };

    const sum = (): number => {
      let value = product();

      while (tokens[at] === "+" || tokens[at] === "-") value = tokens[at++] === "+" ? value + product() : value - product();

      return value;
    };

    const result = sum();

    return at === tokens.length && Number.isFinite(result) ? result : null;
  }

  const TOKEN = /\$\{(?<expression>[^{}]*)\}(?:\.(?<decimals>\d))?|\$(?<operator>[/*])(?<factor>\d+);(?<scaledSpell>\d*)[smSM](?<scaledEffect>\d)|\$(?<spell>\d*)(?:[smSM](?<effect>\d)|(?<duration>d)(?![a-z]))|\$[lL](?<one>[^:;$]*):(?<many>[^:;$]*);/gu;

  function fill(talent: Talent, sentence: string, rank: number): { readonly template: string; readonly values: readonly string[] } | null {
    const values: string[] = [];
    let failed = false;
    let last = 0;

    const value = (spell: string | undefined, effect: string | undefined): number | null =>
      pointsAt(talent, spell === undefined || spell === "" ? talent.spell : spell, Number(effect) - 1, rank);

    const add = (text: string | null): string => {
      if (text === null) failed = true;
      else values.push(text);

      return "{}";
    };

    const template = sentence.replace(TOKEN, (...found: unknown[]) => {
      const groups = Object.fromEntries(Object.entries(found.at(-1) ?? {}).map(([key, part]) => [key, part === undefined ? undefined : String(part)]));

      if (groups["expression"] !== undefined) {
        const inner = groups["expression"].replace(/\$(\d*)[smSM](\d)/gu, (_match, spell: string, effect: string) => {
          const points = value(spell, effect);

          if (points === null) failed = true;

          return `(${points ?? 0})`;
        });

        const signed = compute(inner);
        const result = signed === null ? null : Math.abs(signed);

        last = result ?? 0;

        return add(result === null ? null : groups["decimals"] === undefined ? shown(result) : result.toFixed(Number(groups["decimals"])));
      }

      if (groups["operator"] !== undefined) {
        const points = value(groups["scaledSpell"], groups["scaledEffect"]);
        const factor = Number(groups["factor"]);

        last = points === null ? 0 : Math.abs(groups["operator"] === "/" ? points / factor : points * factor);

        return add(points === null ? null : shown(last));
      }

      if (groups["effect"] !== undefined) {
        const points = value(groups["spell"], groups["effect"]);

        last = Math.abs(points ?? 0);

        return add(points === null ? null : shown(last));
      }

      if (groups["duration"] !== undefined) {
        const spell = groups["spell"] === undefined || groups["spell"] === "" ? talent.spell : groups["spell"];
        const duration = durationOf(spell);

        last = Number.parseFloat(duration ?? "0");

        return add(duration);
      }

      return add(last === 1 ? groups["one"] ?? "" : groups["many"] ?? "");
    });

    return failed || /[$|]/u.test(template.replaceAll("{}", "")) ? null : { template, values };
  }

  interface TalentText {
    readonly template: string;
    readonly ranks: readonly (readonly string[])[];
  }

  function textOf(talent: Talent, description: string): TalentText {
    const sentences = description.replace(/\|c[0-9a-f]{8}|\|r/giu, "").split(/(?<=[.!])\s+(?=[A-Z])|[\r\n]+/u).map(line => line.trim());
    const ranks = Array.from({ length: talent.max }, (_, index) => index + 1);

    const kept = sentences.flatMap(sentence => {
      const filled = ranks.map(rank => fill(talent, sentence, rank));

      return sentence === "" || filled.some(item => item === null) ? [] : [filled.flatMap(item => item === null ? [] : [item])];
    });

    const template = kept.map(filled => filled[0]?.template ?? "").join(" ");
    const values = ranks.map((_, index) => kept.flatMap(filled => filled[index]?.values ?? []));
    const same = values.every(row => row.join("|") === values[0]?.join("|"));

    if (!same) return { template, ranks: values };
    let at = 0;

    return { template: template.replace(/\{\}/gu, () => values[0]?.[at++] ?? ""), ranks: [] };
  }

  const treeClass = new Map(table("SkillLineXTraitTree").flatMap(row => {
    const known = CLASS_OF_SKILL_LINE.get(row["SkillLineID"] ?? "");

    if (known === undefined) return [];
    const line = table("SkillLine").find(item => item["ID"] === row["SkillLineID"])?.["DisplayName_lang"];

    if (line !== known.line) throw new Error(`Skill line ${row["SkillLineID"]} is ${line}, not ${known.line}. Check the class table.`);

    return [[row["TraitTreeID"] ?? "", known.owner] as const];
  }));

  const entries = by(table("TraitNodeEntry"), "ID");

  const nodeEntries = grouped(table("TraitNodeXTraitNodeEntry"), "TraitNodeID");

  const talents: Record<string, readonly [string, number, number, string, string, readonly (readonly string[])[]]> = {};

  for (const node of table("TraitNode")) {
    const owner = treeClass.get(node["TraitTreeID"] ?? "");

    if (owner === undefined) continue;

    for (const link of nodeEntries.get(node["ID"] ?? "") ?? []) {
      const entry = entries.get(link["TraitNodeEntryID"] ?? "");
      const definition = definitions.get(entry?.["TraitDefinitionID"] ?? "");

      if (entry === undefined || definition === undefined) continue;
      const spell = definition["SpellID"] ?? "";
      const name = definition["OverrideName_lang"] || spellNames.get(spell)?.["Name_lang"];

      if (name === undefined || name === "") continue;
      const talent: Talent = { spell, definition: definition["ID"] ?? "", max: Number(entry["MaxRanks"]) };
      const { template, ranks } = textOf(talent, definition["OverrideDescription_lang"] || spellTexts.get(spell)?.["Description_lang"] || "");

      talents[entry["ID"] ?? ""] = [name, Number(spell), talent.max, owner, template, ranks];
    }
  }

  function enchantLabel(row: Row, name: string): string {
    const spellValue = (token: string, spell: string, slot: string): string => {
      const points = spellPoints(spell, Number(slot) - 1);

      return points === null ? token : shown(Math.abs(points));
    };

    const label = name.replace(/\|c[0-9a-f]{8}|\|r/giu, "")
      .replace(/^\+\$i /u, "")
      .replace(/^\$@spelldesc(\d+)$/u, (token, spell: string) => spellNames.get(spell)?.["Name_lang"] || token)
      .replace(/\$k(\d)/gu, (token, slot: string) => {
        const index = Number(slot) - 1;

        if (row[`Effect_${index}`] === "3") return spellValue(token, row[`EffectArg_${index}`] ?? "", "1");

        return row[`EffectPointsMin_${index}`] || token;
      })
      .replace(/\$(\d+)[sM](\d)/gu, spellValue);

    if (label.includes("$")) throw new Error(`Unresolved enchant ${row["ID"]}: ${label}`);

    return label;
  }

  const enchants = Object.fromEntries(table("SpellItemEnchantment").flatMap(row => row["Name_lang"] ? [[row["ID"] ?? "", enchantLabel(row, row["Name_lang"])]] : []));

  const talentCount = Object.keys(talents).length;
  const enchantCount = Object.keys(enchants).length;

  if (talentCount === 0 || enchantCount === 0) throw new Error("No talent or enchant rows were read.");

  const source = `export const GAME_SOURCE = ${JSON.stringify(`https://wago.tools/db2/<Table>/csv?build=${build}`)};

export const TALENT_ROWS = ${JSON.stringify(JSON.stringify(talents))};

export const ENCHANT_ROWS = ${JSON.stringify(JSON.stringify(enchants))};
`;

  return { source, talentCount, enchantCount };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, build] = process.argv.slice(2);

  if (directory === undefined || build === undefined) throw new Error("Use: node apps/bot/scripts/build-game-data.ts <directory of CSV files> <build number>");
  const built = buildGameDataSource(directory, build);
  writeFileSync(OUTPUT, built.source);
  console.log(`${built.talentCount} talents, ${built.enchantCount} enchants, ${(Buffer.byteLength(built.source) / 1_000).toFixed(0)} KB`);
}
