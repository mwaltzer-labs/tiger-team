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
  for (const token of ["--stone-rail", "--stone-panel", "--stone-control", "--stone-sel", "--stone-bevel", "--stone-edge", "--stone-dim"]) {
    assert.ok(tokensCss.includes(`${token}:`), `${token} is declared in tokens.ts`);
  }

  for (const unused of ["--stone-lift:", "--status-ok:", "--status-warn:"]) {
    assert.equal(tokensCss.includes(unused), false, `unused token ${unused} stays removed`);
  }

  assert.equal(siteCss.includes(".loot-date"), false, "unused .loot-date selector stays removed");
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
});
