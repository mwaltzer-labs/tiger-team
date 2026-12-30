import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { SITE_CSS_HASH, siteCssHref } from "../src/page.ts";
import { siteCss } from "../src/styles.ts";
import { tokensCss } from "../src/tokens.ts";

function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;

  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }

  return (hash >>> 0).toString(16).padStart(8, "0");
}

test("SITE_CSS_HASH matches siteCss and page.ts stays decoupled from styles.ts", async () => {
  const expected = fnv1aHex(siteCss);

  assert.equal(SITE_CSS_HASH, expected);
  assert.equal(siteCssHref, `/styles/site.${expected}.css`);

  const pageSource = await readFile(new URL("../src/page.ts", import.meta.url), "utf8");

  assert.equal(pageSource.includes("./styles.ts"), false, "page.ts must not embed siteCss into Worker bundles");
});

test("no custom property is defined twice, so a token cannot be shadowed by a layout variable", () => {
  const names = Array.from(siteCss.matchAll(/(?<![\w-])(--[a-z][a-z0-9-]*)\s*:/gu), match => match[1] ?? "");
  const repeated = names.filter((name, index) => names.indexOf(name) !== index);

  assert.deepEqual(repeated, []);
});

test("every WebKit mask declaration is a real property", () => {
  assert.doesNotMatch(siteCss, /-webkit--webkit/u);
  assert.ok(/-webkit-mask:/u.test(siteCss), "the icon masks keep their WebKit form");
});

test("Carved Stone surface tokens are defined in tokens.ts and astra.css introduces no loose colors or off-scale font sizes", async () => {
  for (const token of ["--accent-text", "--stone-rail", "--stone-panel", "--stone-control", "--stone-sel", "--stone-bevel", "--stone-edge", "--stone-dim"]) {
    assert.ok(tokensCss.includes(`${token}:`), `${token} is declared in tokens.ts`);
  }

  for (const unused of ["--stone-lift:", "--status-ok:", "--status-warn:", "--missing-mark:"]) {
    assert.equal(tokensCss.includes(unused), false, `unused token ${unused} stays removed`);
  }

  assert.equal(siteCss.includes(".loot-date"), false, "unused .loot-date selector stays removed");
  assert.equal(siteCss.includes(".table-scroll.is-soon"), false, "readable loot table does not dim to 0.4 opacity");
  assert.equal((await readFile(new URL("../../../apps/site/src/pages/loot.astro", import.meta.url), "utf8")).includes("is-soon"), false, "loot.astro removes unused is-soon class");
  assert.ok(
    siteCss.indexOf(".page-wide .m .table-scroll.loot-scroll { max-width: none; }") > siteCss.indexOf(".page-wide .m .table-scroll { max-width: 64rem; }"),
    "full-width loot table override follows and beats the 64rem table-scroll rule",
  );
  assert.doesNotMatch(siteCss, /\.top \.sitenav \{[^}]*flex-wrap:\s*nowrap/u, "narrow-screen site nav wraps instead of scrolling off-screen");

  const astraCss = await readFile(new URL("../../../apps/site/src/styles/astra.css", import.meta.url), "utf8");
  const stripped = astraCss.replace(/data:[^"')]+/gu, "");

  assert.doesNotMatch(stripped, /#[0-9a-f]{3,8}\b|rgba?\(/iu, "astra.css uses only shared color tokens");
  assert.doesNotMatch(stripped, /--astra-orange/u, "the second orange variable is removed");

  for (const match of stripped.matchAll(/font-size\s*:\s*([^;}\n]+)/gu)) {
    const value = (match[1] ?? "").trim();

    assert.ok(value.startsWith("var(--text-") || value === "inherit", `off-scale font-size in astra.css: ${value}`);
  }
});

test("website stylesheets contain no 2px or 3px colored left-only borders or left inset shadows", async () => {
  const targets = [
    ["packages/ui/src/styles.ts", siteCss],
    ["apps/site/src/styles/astra.css", await readFile(new URL("../../../apps/site/src/styles/astra.css", import.meta.url), "utf8")],
    ["apps/site/src/styles/data-report.css", await readFile(new URL("../../../apps/site/src/styles/data-report.css", import.meta.url), "utf8")],
    ["apps/site/src/styles/roster-assistant.css", await readFile(new URL("../../../apps/site/src/styles/roster-assistant.css", import.meta.url), "utf8")],
    ["apps/site/src/components/EventsApp.astro", await readFile(new URL("../../../apps/site/src/components/EventsApp.astro", import.meta.url), "utf8")],
    ["apps/site/src/pages/loot-system.astro", await readFile(new URL("../../../apps/site/src/pages/loot-system.astro", import.meta.url), "utf8")],
  ] as const;

  for (const [label, content] of targets) {
    assert.doesNotMatch(content, /border-left\s*:\s*[23]px|border-left-color|box-shadow\s*:\s*inset\s+[23]px\s+0/u, `${label} has no left-only accent border`);
  }
});

test("shared site CSS normalizes Worker nav links, portal headings, focus rings, prized controls, and details.more borders", () => {
  assert.match(siteCss, /\.top \.sitenav a, \.top > a:not\(\.wm\) \{[^}]*min-height:\s*44px/u, "shared CSS gives desktop Worker nav and back links 44px target height");
  assert.match(siteCss, /\.page-portal \.m \.head h1 \{[^}]*font-size:\s*var\(--text-statement\)/u, "shared portal heading class normalizes H1 size");
  assert.doesNotMatch(siteCss, /:focus(?:-visible)?\s*\{[^}]*outline:\s*1px solid var\(--accent\)/u, "focus styles do not drift to 1px --accent");
  assert.doesNotMatch(siteCss, /:focus(?:-visible)?\s*\{[^}]*outline:\s*2px solid var\(--text\)/u, "focus styles do not drift to --text");
  assert.doesNotMatch(siteCss, /^\s*\.more\s*\{[^}]*border-top:/mu, "details disclosure top border is scoped to details.more and never hits a.more");
  assert.match(siteCss, /details\.more\s*\{[^}]*border-top:\s*1px solid var\(--line\)/u, "details.more retains its disclosure top border");
  assert.match(siteCss, /\.prized-btn\s*\{[^}]*min-height:\s*44px/u, "prized buttons enforce 44px height on desktop and mobile");
  assert.match(siteCss, /\.prized-select\s*\{[^}]*min-height:\s*44px/u, "prized selects enforce 44px height to match prized buttons");
  assert.match(siteCss, /\.field input::placeholder,\s*\.field textarea::placeholder\s*\{[^}]*color:\s*var\(--placeholder\);[^}]*opacity:\s*1/u, "shared .field placeholders use --placeholder at full opacity");
  assert.match(siteCss, /\.screen textarea::placeholder,\s*\.screen input\.line::placeholder\s*\{[^}]*color:\s*var\(--placeholder\);[^}]*opacity:\s*1/u, "apply screen placeholders use --placeholder at full opacity");
});

type Rgb = readonly [number, number, number];

function tokenHex(name: string): string {
  const hex = new RegExp(`${name}:\\s*#([0-9a-f]{6})\\b`, "u").exec(tokensCss)?.[1];

  assert.ok(hex, `${name} is a six-digit hex token`);

  return hex;
}

function tokenRgb(name: string): Rgb {
  const hex = tokenHex(name);

  return [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
  ];
}

function channelLuminance(value: number): number {
  const channel = value / 255;

  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const lumA = luminance(a);
  const lumB = luminance(b);
  const light = Math.max(lumA, lumB);
  const dark = Math.min(lumA, lumB);

  return (light + 0.05) / (dark + 0.05);
}

const WOW_CLASS_COLORS = {
  "--class-warrior": "c69b6d",
  "--class-paladin": "f48cba",
  "--class-hunter": "aad372",
  "--class-rogue": "fff468",
  "--class-priest": "ffffff",
  "--class-shaman": "2f8fff",
  "--class-mage": "3fc7eb",
  "--class-warlock": "8788ee",
  "--class-druid": "ff7c0a",
} as const;

const PAGE_SURFACES = ["--bg", "--raise", "--raise-accent", "--stone-rail", "--stone-panel"] as const;

const ALL_SURFACES = [...PAGE_SURFACES, "--stone-control", "--stone-sel"] as const;

const UI_TEXT_TOKENS = ["--text", "--dim", "--stone-dim", "--accent-text", "--focus-ring", "--role-damage"] as const;

function assertPairs(foregrounds: readonly string[], backgrounds: readonly string[], minimum: number) {
  for (const fg of foregrounds) {
    for (const bg of backgrounds) {
      const ratio = contrast(tokenRgb(fg), tokenRgb(bg));

      assert.ok(ratio >= minimum, `${fg} on ${bg} is ${ratio.toFixed(2)}:1, below ${minimum}:1`);
    }
  }
}

test("all nine WoW class colors remain locked to their game values", () => {
  for (const [name, expected] of Object.entries(WOW_CLASS_COLORS)) {
    assert.equal(tokenHex(name), expected, `${name} stays #${expected}`);
  }
});

test("WCAG AAA: every non-class UI text token is at least 7:1 on every surface it can use", () => {
  assertPairs(UI_TEXT_TOKENS, ALL_SURFACES, 7);
  assertPairs(["--open", "--placeholder"], PAGE_SURFACES, 7);
  assertPairs(["--stone-dim"], ["--track"], 7);
  assertPairs(["--bg"], ["--accent", "--accent-text", "--text", "--focus-ring"], 7);
});

test("WCAG 1.4.11: interactive control outlines and accent graphics are at least 3:1", () => {
  assertPairs(["--stone-edge", "--line-strong", "--line-link", "--accent", "--focus-ring"], ALL_SURFACES, 3);
  assertPairs(["--accent"], ["--track"], 3);
});

test("accent fills, rules, and outlines never colour text across site and portal styles", async () => {
  const targets = [
    ["packages/ui/src/styles.ts", siteCss],
    ["apps/site/src/styles/astra.css", await readFile(new URL("../../../apps/site/src/styles/astra.css", import.meta.url), "utf8")],
    ["apps/site/src/styles/data-report.css", await readFile(new URL("../../../apps/site/src/styles/data-report.css", import.meta.url), "utf8")],
    ["apps/site/src/styles/raid-picker.css", await readFile(new URL("../../../apps/site/src/styles/raid-picker.css", import.meta.url), "utf8")],
    ["apps/site/src/styles/roster-assistant.css", await readFile(new URL("../../../apps/site/src/styles/roster-assistant.css", import.meta.url), "utf8")],
    ["apps/site/src/components/EventsApp.astro", await readFile(new URL("../../../apps/site/src/components/EventsApp.astro", import.meta.url), "utf8")],
    ["apps/site/src/pages/loot-system.astro", await readFile(new URL("../../../apps/site/src/pages/loot-system.astro", import.meta.url), "utf8")],
    ["apps/site/src/components/PolicyDocument.astro", await readFile(new URL("../../../apps/site/src/components/PolicyDocument.astro", import.meta.url), "utf8")],
    ["apps/bot/src/addon-web.ts", await readFile(new URL("../../../apps/bot/src/addon-web.ts", import.meta.url), "utf8")],
    ["apps/bot/src/officer-handbook.ts", await readFile(new URL("../../../apps/bot/src/officer-handbook.ts", import.meta.url), "utf8")],
  ] as const;

  for (const [label, content] of targets) {
    const wrong = Array.from(
      content.matchAll(/(?<![-\w])color\s*:\s*var\(--(accent|orange|track|line|line-strong|line-link|stone-edge|stone-bevel)\)/gu),
      match => match[0],
    );

    assert.deepEqual(wrong, [], `${label} uses --accent-text rather than fill or outline tokens for text`);
  }

  assert.doesNotMatch(siteCss, /%23c9782f|%238f8d88/iu, "inline SVGs in siteCss use updated AAA colors");

  const assistantCss = await readFile(new URL("../../../apps/site/src/styles/roster-assistant.css", import.meta.url), "utf8");
  const raidPickerCss = await readFile(new URL("../../../apps/site/src/styles/raid-picker.css", import.meta.url), "utf8");
  const eventsAstro = await readFile(new URL("../../../apps/site/src/components/EventsApp.astro", import.meta.url), "utf8");

  assert.match(assistantCss, /\[data-assistant-form\] textarea::placeholder\s*\{[^}]*color:\s*var\(--stone-dim\);[^}]*opacity:\s*1/u, "assistant form placeholder covers both dock and open drawer");
  assert.match(raidPickerCss, /\.events-app \.roster-picker-tile\s*\{[^}]*border:\s*1px solid var\(--stone-edge\)/u, "roster picker tiles meet WCAG 1.4.11 boundary contrast");
  assert.match(eventsAstro, /\.events-app button\.events-mine-run\s*\{[^}]*border:\s*1px solid var\(--stone-edge\)/u, "events-mine-run buttons meet WCAG 1.4.11 boundary contrast");
});
