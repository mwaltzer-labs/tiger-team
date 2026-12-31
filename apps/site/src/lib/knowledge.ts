import { LOOT_EXPLAINER_LEDE, LOOT_RULES_LEDE } from "./loot-copy.ts";
import { splitPolicy } from "./policy-sections.ts";
import { roleGroups } from "./roles.ts";

export interface SiteKnowledgeSection {
  readonly title: string;
  readonly url: string;
  readonly text: string;
}

const MAX_SECTION_LENGTH = 2_000;

function plainText(html: string): string {
  return html
    .replace(/<\/(?:p|li|h[1-6]|tr|table|ul|ol|pre)>/giu, "\n\n")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<[^>]*>/gu, " ")
    .replace(/&#(x[\da-f]+|\d+);/giu, (_match, value: string) => {
      const code = value.startsWith("x") ? Number.parseInt(value.slice(1), 16) : Number(value);

      return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp|mdash|ndash|rsquo|lsquo|rdquo|ldquo);/giu, (_match, value: string) => {
      const entities = new Map([
        ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"],
        ["nbsp", " "], ["mdash", "—"], ["ndash", "–"], ["rsquo", "’"],
        ["lsquo", "‘"], ["rdquo", "”"], ["ldquo", "“"],
      ]);

      return entities.get(value.toLowerCase()) ?? " ";
    })
    .replace(/[ \t]+/gu, " ")
    .replace(/\n\s*\n\s*\n+/gu, "\n\n")
    .trim();
}

function sections(title: string, url: string, text: string): SiteKnowledgeSection[] {
  const output: SiteKnowledgeSection[] = [];
  let rest = text.trim();

  while (rest.length > 0) {
    const boundary = rest.lastIndexOf(" ", MAX_SECTION_LENGTH);
    const cut = rest.length <= MAX_SECTION_LENGTH || boundary <= MAX_SECTION_LENGTH / 2 ? MAX_SECTION_LENGTH : boundary;
    output.push({ title: output.length === 0 ? title : `${title} (${output.length + 1})`, url, text: rest.slice(0, cut).trim() });
    rest = rest.slice(cut).trim();
  }

  return output;
}

function copyText(copy: ReadonlyMap<string, string>, keys: readonly string[]): string {
  return keys.map(key => copy.get(key) ?? "")
    .flatMap(value => value === "" ? [] : [value.replace(" :: ", ": ")])
    .join("\n\n");
}

export function buildSiteKnowledge(copy: ReadonlyMap<string, string>, policyHtml: string): readonly SiteKnowledgeSection[] {
  const output: SiteKnowledgeSection[] = [];
  const raidNights = copy.get("facts.raids.value");

  output.push(...sections("Tiger Team at a glance", "/", [
    copyText(copy, ["hero.context", "hero.definition"]),
    raidNights ? `Raid nights: ${raidNights}.` : "",
  ].filter(Boolean).join("\n\n")));

  const fitHeading = copy.get("home.fit.heading");

  if (fitHeading) {
    const keys = [...copy.keys()].filter(key => /^home\.(?:fit|stand)\.\d+$/u.test(key));
    output.push(...sections(fitHeading, "/", copyText(copy, keys)));
  }

  output.push(...sections(copy.get("roles.structure.heading") ?? "How the team is organized", "/team",
    copyText(copy, ["roles.structure.1", "roles.structure.2", "roles.structure.3", "roles.structure.4", "roles.structure.5", "roles.structure.6", "roles.time", "roles.note"])));

  output.push(...sections(copy.get("apply.title") ?? "Apply", "/apply",
    copyText(copy, ["apply.intro", "apply.age.help", "apply.position.help", "apply.schedule.help"])));
  let raidTitle = copy.get("raiding.title") ?? "How we raid";
  let raidParts = [copy.get("raiding.lede") ?? ""];

  const addRaidSection = (): void => {
    output.push(...sections(raidTitle, "/raiding", raidParts.filter(Boolean).join("\n\n")));
  };

  for (const [key, value] of copy) {
    if (!key.startsWith("raiding.") || key === "raiding.title" || key === "raiding.lede" || key.startsWith("raiding.more.")) continue;

    if (key.endsWith(".heading")) {
      addRaidSection();
      raidTitle = value;
      raidParts = [];
    } else if (value !== "") {
      raidParts.push(value.replace(" :: ", ": ").replaceAll(" | ", " "));
    }
  }

  addRaidSection();
  const more = copy.get("raiding.more.text");

  if (more) output.push(...sections(copy.get("raiding.more.summary") ?? "More about the guild", "/raiding", more));

  for (const slug of roleGroups.flat()) {
    const prefix = `role.${slug}.`;
    const title = copy.get(`${prefix}title`);

    if (!title) continue;

    const body = ["summary", "where", "responsibilities", "expect", "apply"].flatMap(key => {
      const value = copy.get(`${prefix}${key}`);

      return value ? [value] : [];
    }).join("\n\n");

    output.push(...sections(title, `/roles/${slug}`, body));
  }

  output.push(...sections("How the loot system works", "/loot-system", [LOOT_EXPLAINER_LEDE, copyText(copy, ["home.loot.text"])].filter(Boolean).join("\n\n")));
  output.push(...sections("Loot rules", "/loot-system/rules", LOOT_RULES_LEDE));

  const policy = splitPolicy(policyHtml);
  output.push(...sections("Loot policy terms", "/loot-system/rules", plainText(policy.intro)));

  for (const section of policy.sections) {
    const title = plainText(section.headingHtml);
    output.push(...sections(title, `/loot-system/rules#${section.id}`, plainText(section.bodyHtml)));
  }

  return output;
}
