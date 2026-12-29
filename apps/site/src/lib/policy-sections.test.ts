import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { policyNotes, splitPolicy } from "./policy-sections.ts";

const notes = [["1. First", "note one"], ["2. Second", "note two"]] as const;

const HTML = '<p>lead</p><h2 id="a">1. First</h2><p>one</p><h2 id="b">2. Second</h2><p>two</p><h3>sub</h3>';

test("every numbered heading becomes its own section, in order", () => {
  const { sections } = splitPolicy(HTML, notes);

  assert.equal(sections.length, 2);
  assert.deepEqual(sections.map(section => section.id), ["policy-1", "policy-2"]);
  assert.match(sections[0]?.headingHtml ?? "", /1\. First/);
  assert.equal(sections[0]?.note, "note one");
});

test("a section keeps everything up to the next numbered heading", () => {
  const { sections } = splitPolicy(HTML, notes);

  assert.equal(sections[0]?.bodyHtml, "<p>one</p>");
  assert.equal(sections[1]?.bodyHtml, "<p>two</p><h3>sub</h3>");
});

test("content before the first numbered heading is kept, not dropped", () => {
  const { intro } = splitPolicy(HTML, notes);

  assert.equal(intro, "<p>lead</p>");
});

test("html with no numbered headings is returned whole", () => {
  const { intro, sections } = splitPolicy("<p>only</p>", []);

  assert.equal(intro, "<p>only</p>");
  assert.equal(sections.length, 0);
});

test("policy notes match the actual policy headings", async () => {
  const markdown = await readFile(new URL("../content/quartermaster-policy.md", import.meta.url), "utf8");
  const html = markdown.split("\n").filter(line => line.startsWith("## ")).map(line => `<h2>${line.slice(3)}</h2>`).join("");
  const { sections } = splitPolicy(html, policyNotes);
  assert.equal(sections.length, 18);
  assert.equal(sections[16]?.note, "List order, opting in, and passing on an offer.");
  assert.equal(sections[17]?.note, "Published rules, access, and corrections.");
  assert.throws(() => splitPolicy(html.replace("17. Legendary chains", "17. Changed"), policyNotes));
  assert.throws(() => splitPolicy(html.replace(/<h2>17\. Legendary chains<\/h2>/, ""), policyNotes));
});

const CANONICAL_LEGENDARY_POLICY = [
  "Each Legendary uses the starting Prized Main Spec tiebreaker order for the current loot season. In Season 1, this is the original randomized draw. In subsequent seasons, it is the inherited order established from the previous season's closing Prized Main Spec standings.",
  "Legendary priority remains fixed throughout the season. Members who enroll later join the back of the order. Receiving a Legendary through the list does not change credit, turns or priority for another Legendary.",
  "At the beginning of each new loot season, Legendary priority follows the new season's opening Prized Main Spec order. Existing Legendary ownership and chain progress are preserved.",
].join("\n\n");

test("policy and Legendary design keep the exact canonical seasonal wording without lifetime claims", async () => {
  const policy = await readFile(new URL("../content/quartermaster-policy.md", import.meta.url), "utf8");
  const design = await readFile(new URL("../../../../docs/legendary-chains-design.md", import.meta.url), "utf8");

  assert.ok(policy.includes(CANONICAL_LEGENDARY_POLICY), "policy must contain the exact canonical seasonal text");
  assert.ok(design.includes(CANONICAL_LEGENDARY_POLICY), "design doc must contain the exact canonical seasonal text");

  for (const stale of [/original season-one order/iu, /same for every Legendary and every season/iu, /Permanent for all seasons/iu, /One permanent position per member/iu]) {
    assert.doesNotMatch(policy, stale);
    assert.doesNotMatch(design, stale);
  }

  assert.match(policy, /## 6\. New raids and loot seasons[\s\S]*opening Prized Main Spec order/u);
  assert.match(policy, /## 7\. Example: moving to a new season[\s\S]*Legendary list runs during that new season/u);
  assert.match(policy, /## 14\. Questions about season changes[\s\S]*What happens to Legendary priority in a new season/u);
});

test("the policy button names its next action after manual section changes", async t => {
  class Details extends EventTarget {
    open = false;
  }

  const first = new Details();
  const last = new Details();
  const button = Object.assign(new EventTarget(), { textContent: "Open all sections", removeAttribute() {} });

  const document = {
    querySelector: () => button,
    querySelectorAll: () => [first, last],
    getElementById: (id: string) => id === "policy-1" ? first : null,
  };

  const window = Object.assign(new EventTarget(), { location: { hash: "#policy-1" } });

  for (const [name, value] of Object.entries({ document, window, HTMLDetailsElement: Details })) {
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => { Reflect.deleteProperty(globalThis, name); });
  }

  await import(new URL("../scripts/policy-document.ts", import.meta.url).href);
  assert.ok(first.open);
  assert.equal(button.textContent, "Open all sections");
  last.open = true;
  last.dispatchEvent(new Event("toggle"));
  assert.equal(button.textContent, "Close all sections");
  button.dispatchEvent(new Event("click"));
  assert.ok(!first.open && !last.open);
  button.dispatchEvent(new Event("click"));
  assert.ok(first.open && last.open);
  first.open = false;
  first.dispatchEvent(new Event("toggle"));
  assert.equal(button.textContent, "Open all sections");
  button.dispatchEvent(new Event("click"));
  assert.ok(first.open && last.open);
  assert.equal(button.textContent, "Close all sections");
});

test("collapsed policy and report details sections do not use content-visibility intrinsic-size placeholders", async () => {
  const policyComponent = await readFile(new URL("../components/PolicyDocument.astro", import.meta.url), "utf8");
  const reportCss = await readFile(new URL("../styles/data-report.css", import.meta.url), "utf8");

  const policyRule = policyComponent.match(/\.qm-policy-section\s*\{[^}]*\}/u)?.[0] ?? "";
  const canvasRule = reportCss.match(/\.canvas-section\s*\{[^}]*\}/u)?.[0] ?? "";

  assert.ok(policyRule.length > 0, "PolicyDocument defines .qm-policy-section");
  assert.doesNotMatch(policyRule, /content-visibility\s*:\s*auto/u);
  assert.doesNotMatch(policyRule, /contain-intrinsic-size\s*:/u);

  assert.ok(canvasRule.length > 0, "data-report.css defines .canvas-section");
  assert.doesNotMatch(canvasRule, /content-visibility\s*:\s*auto/u);
  assert.doesNotMatch(canvasRule, /contain-intrinsic-size\s*:/u);
});
