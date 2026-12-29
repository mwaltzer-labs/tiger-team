import assert from "node:assert/strict";
import { test } from "node:test";
import type { Repo } from "./repo.ts";
import { checkDocs, isDoc, RULES } from "./check-docs.ts";

const TOC = "addon/TigerQuartermaster/TigerQuartermaster.toc";

const BASE = {
  "package.json": JSON.stringify({ name: "root", scripts: { lint: "x", "lint:docs": "x" } }),
  "apps/bot/package.json": JSON.stringify({ name: "@tiger/bot", scripts: { e2e: "x" } }),
  "apps/bot/src/real.ts": "export {};\n",
  "docs/deep/real.md": "A nested doc.\n",
  "docs/real.md": "# Top\n\nA doc.\n",
  [TOC]: "## Version: 1.2.3\n",
} satisfies Record<string, string>;

function repoWith(extra: Record<string, string>): Repo {
  const text = new Map(Object.entries({ ...BASE, ...extra }));

  return { files: [...text.keys()], text };
}

function rulesHit(extra: Record<string, string>): string[] {
  return checkDocs(repoWith(extra)).map((item) => item.rule);
}

test("the base repo is clean", () => {
  assert.deepEqual(rulesHit({}), []);
});

test("every rule has a row with a reason", () => {
  for (const rule of RULES) assert.ok(rule.why.length > 10, rule.id);
});

test("only the named Markdown files are docs", () => {
  assert.ok(isDoc("README.md") && isDoc("docs/a/b.md") && isDoc("addon/SYNC.md") && isDoc("apps/bot/README.md"));
  assert.ok(isDoc("apps/bot/test/core/sim/FINDINGS.md") && isDoc("tools/qm-uploader/README.md"));
  assert.ok(!isDoc("apps/site/src/content/terms.md") && !isDoc("apps/bot/skills/loot-guide.md") && !isDoc("docs/event.tsv"));
});

test("the Raid Tools design rules are checked like every other doc", () => {
  assert.deepEqual(rulesHit({ "docs/raid-tools-design.md": "See `apps/bot/src/real.ts`.\n" }), []);
  assert.deepEqual(rulesHit({ "docs/raid-tools-design.md": "See `addon/gone.lua`.\n" }), ["path"]);
});

test("path: a repo path that exists passes, a missing one fails", () => {
  assert.deepEqual(rulesHit({ "README.md": "See `apps/bot/src/real.ts` and `real.ts` and `docs/`.\n" }), []);
  assert.deepEqual(rulesHit({ "README.md": "See `apps/bot/src/gone.ts`.\n" }), ["path"]);
  assert.deepEqual(rulesHit({ "README.md": "See `gone.ts` and `gone.md`.\n" }), ["path", "path"]);
});

test("path: globs and placeholders match, runtime names and build folders are not repo paths", () => {
  assert.deepEqual(rulesHit({ "README.md": "`apps/bot/src/*.ts` `apps/bot/src/<name>.ts` `docs/<topic>.md`\n" }), []);
  assert.deepEqual(rulesHit({ "README.md": "`apps/nope/*.sql`\n" }), ["path"]);
  assert.deepEqual(rulesHit({ "README.md": "`apps/bot/src/*.sql` `apps/<app>/src` `apps/bot/<x>/`\n" }), []);
  assert.deepEqual(rulesHit({ "README.md": "`apps/<app>/gone/x.ts`\n" }), ["path"]);
  assert.deepEqual(rulesHit({ "README.md": "`<name>.md` `docs/**/*.md` `docs/*/gone.md`\n" }), []);
  assert.deepEqual(rulesHit({ "README.md": "`WTF/Account/x/Data.lua` `installer.json` `packages/core/dist/` `apps/bot/.alchemy/state`\n" }), []);
});

test("path: a line or line:col tail is not part of the path", () => {
  assert.deepEqual(rulesHit({ "apps/bot/README.md": "`apps/bot/src/real.ts:12` `apps/bot/src/real.ts:12:3` `apps/bot/src/real.ts:3-9`\n" }), []);
  assert.deepEqual(rulesHit({ "apps/bot/README.md": "`apps/bot/src/gone.ts:12:3`\n" }), ["path"]);
});

test("link: a relative link that opens passes, a broken one fails", () => {
  assert.deepEqual(rulesHit({ "docs/a.md": "# X\n\n[ok](real.md#top) [web](https://example.com) [anchor](#x)\n" }), []);
  assert.deepEqual(rulesHit({ "docs/a.md": "[bad](gone.md)\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "README.md": "[bad](real.md)\n" }), ["link"]);
});

test("link: a title, ../ and a folder resolve; code spans, globs and placeholders are not links", () => {
  assert.deepEqual(rulesHit({ "docs/a.md": '[t](real.md "Title") [up](../README.md) [dir](deep/) [here](./) [root](../)\n', "README.md": "x\n" }), []);
  assert.deepEqual(rulesHit({ "docs/a.md": "Write `[text](gone.md)` for a link.\n" }), []);
  assert.deepEqual(rulesHit({ "docs/a.md": '[bad](gone.md "Title")\n' }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "[g](*.md)\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "[p](<name>.md)\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "[out](../../x.md)\n" }), ["link"]);
});

test("comment-doc: a code comment may name only a doc that exists", () => {
  assert.deepEqual(rulesHit({ "apps/bot/src/a.ts": "// See docs/real.md for why.\n" }), []);
  assert.deepEqual(rulesHit({ "apps/bot/src/a.ts": "// See docs/gone.md for why.\n" }), ["comment-doc"]);
  assert.deepEqual(rulesHit({ "scripts/check-docs.test.ts": "// docs/gone.md\n" }), []);
});

test("comment-doc: only comment text counts, nested paths work, workflows are read", () => {
  assert.deepEqual(rulesHit({ "apps/bot/src/a.ts": 'const text = "docs/gone.md";\n' }), []);
  assert.deepEqual(rulesHit({ "apps/bot/src/a.ts": 'const text = "Read docs/real.md in #welcome, then docs/gone.md";\n' }), []);
  assert.deepEqual(rulesHit({ "apps/bot/src/a.ts": "// See ../docs/gone.md and https://x.test/docs/gone.md and mydocs/gone.md\n" }), []);
  assert.deepEqual(rulesHit({ "apps/bot/src/a.ts": "/**\n * See docs/deep/real.md\n */\n" }), []);
  assert.deepEqual(rulesHit({ "apps/bot/src/a.ts": "/**\n * See docs/deep/gone.md\n */\n" }), ["comment-doc"]);
  assert.deepEqual(rulesHit({ "apps/bot/src/a.ts": "const x = \"https://example.com docs/gone.md\";\n" }), []);
  assert.deepEqual(rulesHit({ "packages/core/migrations/001_a.sql": "-- See docs/gone.md\n" }), []);
  assert.deepEqual(rulesHit({ "packages/core/src/a.sql": "-- See docs/gone.md\n" }), ["comment-doc"]);
  assert.deepEqual(rulesHit({ "apps/bot/src/a.sql": "-- docs/gone.md\n", "tools/x/a.sh": "echo hi # docs/gone.md\n" }), ["comment-doc", "comment-doc"]);
  assert.deepEqual(rulesHit({ ".github/workflows/ci.yml": "# see docs/real.md\nrun: echo docs/gone.md\n" }), []);
  assert.deepEqual(rulesHit({ ".github/workflows/ci.yml": "# see docs/gone.md\n" }), ["comment-doc"]);
});

test("npm-script: the script must exist in the root or the named workspace", () => {
  assert.deepEqual(rulesHit({ "README.md": "Run `npm run lint`, `npm run e2e --workspace @tiger/bot` or `npm run e2e -w @tiger/bot`.\n" }), []);
  assert.deepEqual(rulesHit({ "README.md": "Run `npm run gone`.\n" }), ["npm-script"]);
  assert.deepEqual(rulesHit({ "README.md": "Run `npm run e2e`.\n" }), ["npm-script"]);
  assert.deepEqual(rulesHit({ "README.md": "Run `npm run gone --workspace @tiger/bot`.\n" }), ["npm-script"]);
  assert.deepEqual(rulesHit({ "README.md": "Run `npm run <script>`.\n" }), []);
});

test("npm-script: punctuation, -- and the workspace-first form", () => {
  assert.deepEqual(rulesHit({ "README.md": "Use npm run lint. Or `npm run lint`, or (npm run lint) or `npm run e2e -w @tiger/bot).`\n" }), []);
  assert.deepEqual(rulesHit({ "README.md": "Run `npm run lint -- --workspace @tiger/gone`.\n" }), []);
  assert.deepEqual(rulesHit({ "README.md": "Run `npm --workspace @tiger/bot run e2e` and `npm -w apps/bot run e2e`.\n" }), []);
  assert.deepEqual(rulesHit({ "README.md": "Run `npm --workspace @tiger/bot run gone`.\n" }), ["npm-script"]);
  assert.deepEqual(rulesHit({ "README.md": "Run `npm run e2e:<shard>` or `npm run gone.`\n" }), ["npm-script", "npm-script"]);
  assert.deepEqual(rulesHit({ "README.md": "Run `npm run lint:<shard>`.\n" }), []);
  assert.deepEqual(rulesHit({ "README.md": "Run `npm run test:<shard>`.\n" }), ["npm-script"]);
  assert.deepEqual(rulesHit({ "README.md": "Use npm run lint or npm run gone.\n" }), ["npm-script"]);
  assert.deepEqual(rulesHit({ "README.md": "Use npm run lint or npm run e2e -w @tiger/bot. Or `npm -w=@tiger/bot run e2e`.\n" }), []);
});

test("addon-version: an addon doc names the TOC version or <version>", () => {
  assert.deepEqual(rulesHit({ "addon/README.md": "Version: 1.2.3. File `x-<version>.zip`, tag v1.2.3.\n" }), []);
  assert.deepEqual(rulesHit({ "addon/README.md": "Version: 1.2.0\n" }), ["addon-version"]);
  assert.deepEqual(rulesHit({ "addon/README.md": "This is TigerQuartermaster v0.9.9.\n" }), ["addon-version"]);
  assert.deepEqual(rulesHit({ "addon/README.md": "# Tiger Team (v0.9.9)\n" }), ["addon-version"]);
  assert.deepEqual(rulesHit({ "addon/README.md": "# Tiger Team (v1.2.3)\n" }), []);
  assert.deepEqual(rulesHit({ "addon/README.md": "The addon uses LibStub v1.0.3 and WoW 5.5.0.\n" }), []);
  assert.deepEqual(rulesHit({ "addon/README.md": "Get TigerQuartermaster-1.0.0.zip\n" }), ["addon-version"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "Version: 9.9.9\n" }), []);
});

test("fence: only an opener without a closer on the same line starts a code block", () => {
  assert.deepEqual(rulesHit({ "docs/a.md": "Use ```inline``` here.\n[x](gone.md)\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "```inline``` and [x](gone.md)\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "```ts\nconst a = 1;\n```\n[x](gone.md)\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "  ```ts\n[x](gone.md)\n  ```\n" }), []);
  assert.deepEqual(rulesHit({ "docs/a.md": "~~~md\n# Fake\napps/bot/src/real.ts:42\n~~~\n[bad](#fake)\n" }), ["anchor"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "~~~~md\n```\napps/bot/src/real.ts:42\n~~~~\n" }), []);
});

test("anchor: a local markdown heading anchor must match a real heading in the target file", () => {
  assert.deepEqual(rulesHit({ "docs/a.md": "# Local Section\n\n## Repeat\n\n### Repeat\n\n[ok](real.md#top) [self](#local-section) [dup](#repeat-1)\n" }), []);
  assert.deepEqual(rulesHit({ "docs/a.md": "# Foo\n\n## Foo-1\n\n## Foo\n\n[a](#foo) [b](#foo-1) [c](#foo-2)\n" }), []);
  assert.deepEqual(rulesHit({ "docs/a.md": "   ## Indented Heading\n\nSetext Heading\n---\n\n## _Italic_ __Bold__ foo_bar [Link](https://example.com/a_(b))\n\n[a](#indented-heading) [b](#setext-heading) [c](#italic-bold-foo_bar-link)\n" }), []);
  assert.deepEqual(rulesHit({ "docs/a.md": "[bad](real.md#missing)\n" }), ["anchor"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "# Real\n\n[bad](#missing)\n" }), ["anchor"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "```md\n# Fake\n```\n[bad](#fake)\n" }), ["anchor"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "[bad](gone.md#top)\n" }), ["link"]);
});

test("source-line-link: hard-coded source line numbers fail in active prose docs and pass in non-active-prose docs", () => {
  assert.deepEqual(rulesHit({ "docs/a.md": "See [impl](../apps/bot/src/real.ts#L12).\n" }), ["source-line-link"]);
  assert.deepEqual(rulesHit({ "README.md": "See [impl](apps/bot/src/real.ts#L12-L24).\n" }), ["source-line-link"]);
  assert.deepEqual(rulesHit({ "AGENTS.md": "See [impl](apps/bot/src/real.ts:42).\n" }), ["link", "source-line-link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "See [code](foo.ts:42).\n" }), ["link", "source-line-link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "See [policy](../scripts/vcs-command-policy.js#L123).\n", "scripts/vcs-command-policy.js": "export {};\n" }), ["source-line-link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "See `scripts/vcs-command-policy.js:42` and `scripts/helper.cjs:7`.\n", "scripts/vcs-command-policy.js": "export {};\n", "scripts/helper.cjs": "module.exports = {};\n" }), ["source-line-link", "source-line-link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "See `apps/bot/src/real.ts:42`.\n" }), ["source-line-link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "See [ext](https://example.com/real.ts#L12).\n" }), []);
  assert.deepEqual(rulesHit({ "apps/bot/README.md": "Tracked at `apps/bot/src/real.ts:42`.\n" }), []);
  assert.deepEqual(rulesHit({ "docs/a.md": "```txt\napps/bot/src/real.ts:42\n```\n" }), []);
});

test("retired-term: deprecated concepts fail in active prose docs and pass in non-active-prose docs", () => {
  const ratstack = checkDocs(repoWith({ "docs/a.md": "Check the ratstack baseline.\n" }));
  assert.deepEqual(ratstack.map((item) => item.rule), ["retired-term"]);
  assert.match(ratstack[0]?.message ?? "", /tools\/oxlint\/tiger\/ or SPEC\.md/u);
  assert.doesNotMatch(ratstack[0]?.message ?? "", /VISION\.md/u);
  assert.deepEqual(rulesHit({ "README.md": "Edit wrangler.toml to deploy.\n" }), ["retired-term"]);
  assert.deepEqual(rulesHit({ "AGENTS.md": "Run eslint before push.\n" }), ["retired-term"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "Format with prettier.\n" }), ["retired-term"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "See https://example.com/eslint/rules and `eslint` and options.prettier and eslint-plugin-example.\n" }), []);
  assert.deepEqual(rulesHit({ "docs/a.md": "```sh\neslint\n```\n~~~sh\nprettier\n~~~\n" }), []);
  assert.deepEqual(rulesHit({ "apps/bot/README.md": "Retired eslint suppression.\n" }), []);
});

test("map-budget: AGENTS.md and README.md stay concise map documents", () => {
  assert.deepEqual(rulesHit({ "AGENTS.md": "line\n".repeat(120), "README.md": "line\n".repeat(180) }), []);
  assert.deepEqual(rulesHit({ "AGENTS.md": "line\n".repeat(121) }), ["map-budget"]);
  assert.deepEqual(rulesHit({ "README.md": "line\n".repeat(181) }), ["map-budget"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "line\n".repeat(250) }), []);
});

test("link and anchor: single-quoted and parenthesized CommonMark titles do not bypass checks", () => {
  assert.deepEqual(rulesHit({ "docs/a.md": "[ok](real.md 'Title') [ok2](real.md (Title)) [ok3](<real.md> 'Title')\n" }), []);
  assert.deepEqual(rulesHit({ "docs/a.md": "[broken](gone.md 'title')\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "[broken](gone.md (title))\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "[broken](real.md#missing 'title')\n" }), ["anchor"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "[broken](real.md#missing (title))\n" }), ["anchor"]);
});

test("reference-style links: full, collapsed, and shortcut definitions are checked for link, anchor, and source-line-link", () => {
  assert.deepEqual(rulesHit({ "docs/a.md": "See [ok][good], [good][], and [good].\n\n[good]: real.md#top 'Title'\n" }), []);
  assert.deepEqual(rulesHit({ "docs/a.md": "See [broken][missing].\n\n[missing]: gone.md\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "See [missing][].\n\n[missing]: gone.md 'Title'\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "See [missing].\n\n[missing]: gone.md (Title)\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "See [bad][ref].\n\n[ref]: real.md#missing\n" }), ["anchor"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "See [impl][src].\n\n[src]: ../apps/bot/src/real.ts#L42\n" }), ["source-line-link"]);
});

test("source-line-link: full GitHub repository blob URLs with source line anchors are rejected", () => {
  assert.deepEqual(
    rulesHit({ "docs/a.md": "See [impl](https://github.com/mwaltzer-labs/tiger-team/blob/main/apps/bot/src/real.ts#L42).\n" }),
    ["source-line-link"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "See https://github.com/mwaltzer-labs/tiger-team/blob/main/apps/bot/src/real.ts#L42-L50.\n" }),
    ["source-line-link"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "See [impl][gh].\n\n[gh]: https://github.com/mwaltzer-labs/tiger-team/blob/main/apps/bot/src/real.ts#L42\n" }),
    ["source-line-link"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "See [file](https://github.com/mwaltzer-labs/tiger-team/blob/main/apps/bot/src/real.ts).\n" }),
    [],
  );
});

test("multi-backtick code spans do not invert and hide broken links or retired terms", () => {
  assert.deepEqual(
    rulesHit({ "docs/a.md": "Use `` ` `` and [broken](gone.md) and `` ` `` here.\n" }),
    ["link"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "Use `` ` `` and ratstack and `` ` `` here.\n" }),
    ["retired-term"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "Literal `` [ok](gone.md) and ratstack `` stays ignored.\n" }),
    [],
  );
});

test("multiline CommonMark links, nested parens, multiline code spans, and query-string GitHub line anchors", () => {
  assert.deepEqual(rulesHit({ "docs/a.md": "[a](gone.md\n 'title')\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "[a]\n\n[a]: gone.md 'title\n continued'\n" }), ["link"]);
  assert.deepEqual(rulesHit({ "docs/a.md": "[a](gone(a(b)).md)\n" }), ["link"]);
  assert.deepEqual(
    rulesHit({ "docs/a.md": "Use `` code\n [bad](gone.md) ratstack `` here.\n" }),
    [],
  );
  assert.deepEqual(
    rulesHit({
      "docs/a.md": "See [impl](https://github.com/mwaltzer-labs/tiger-team/blob/main/apps/bot/src/real.ts?plain=1#L42).\n",
    }),
    ["source-line-link"],
  );
  assert.deepEqual(
    rulesHit({
      "docs/a.md": "See https://github.com/mwaltzer-labs/tiger-team/blob/main/apps/bot/src/real.ts?plain=1#L42.\n",
    }),
    ["source-line-link"],
  );
});

test("reference definitions after ATX headings and in blockquotes, #L42C1 anchors, query prose, and multiline backtick paths", () => {
  assert.deepEqual(
    rulesHit({ "docs/a.md": "See [broken][ref].\n\n## Links\n[ref]: gone.md\n" }),
    ["link"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "> See [broken][ref].\n>\n> [ref]: gone.md\n" }),
    ["link"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "> [ref]: gone.md\n" }),
    ["link"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "See apps/bot/src/real.ts?plain=1#L42.\n" }),
    ["source-line-link"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "See apps/bot/src/real.ts#L42C1 and [impl](../apps/bot/src/real.ts#L42C1-L45C10).\n" }),
    ["source-line-link", "source-line-link"],
  );
  assert.deepEqual(
    rulesHit({
      "docs/a.md": "See https://github.com/mwaltzer-labs/tiger-team/blob/main/apps/bot/src/real.ts?plain=1#L42C1-L45C10.\n",
    }),
    ["source-line-link"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "See `\napps/bot/src/missing.ts\n` here.\n" }),
    ["path"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "See `apps/bot/src/missing.ts\n` here.\n" }),
    ["path"],
  );
  assert.deepEqual(
    rulesHit({ "docs/a.md": "See `\napps/bot/src/real.ts\n` here.\n" }),
    [],
  );
});

test("markdown-layout: ad-hoc and scratch markdown files fail with Fix remediation", () => {
  const disallowed = [
    "TODO.md",
    "NOTES.md",
    "PLAN.md",
    "VISION.md",
    "debt.md",
    "apps/site/docs/activity.md",
    "apps/bot/test/core/sim/AMBIGUITIES.md",
    "docs/TEAM.md",
    "docs/notes.md",
    "docs/todo-items.md",
    "apps/bot/SCRATCH.md",
    "apps/bot/TODO.MD",
    "packages/core/NOTES.mD",
    "packages/core/PLAN.md",
    "docs/sub/SCRATCH.MD",
    "docs/PLAN.Md",
    "docs/draft.markdown",
    "docs/guide.mkd",
    "docs/guide.mdown",
    "docs/guide.mkdn",
    "notes.MARKDOWN",
    "notes.MKD",
    "docs/scratch/topic.md",
    "docs/tmp/topic.md",
    "docs/notes/topic.md",
    "docs/drafts/topic.md",
    "tools/tmp/README.md",
    "apps/bot/scratch/Temp.spec.md",
    "apps/bot/docs/Unrelated.spec.md",
    "apps/bot/test/Unrelated.spec.md",
    "packages/core/Unrelated.spec.md",
    "packages/core/test/Unrelated.spec.md",
    "tools/oxlint/Unrelated.spec.md",
    "addon/sub/Unrelated.spec.md",
    "scripts/NOTES.md",
    "verify/README.md",
  ];

  for (const file of disallowed) {
    const problems = checkDocs(repoWith({ [file]: "# Temporary\n" }));

    assert.deepEqual(problems.map((item) => item.rule), ["markdown-layout"], file);
    assert.match(problems[0]?.message ?? "", /Fix:/u, file);
    assert.match(problems[0]?.message ?? "", /docs\/<topic>\.md/u, file);
  }
});

test("markdown-layout: approved root, docs, addon, skill, content, spec, and tool markdown paths pass", () => {
  const allowed = [
    ".github/SECURITY.md",
    "AGENTS.md",
    "CLAUDE.md",
    "README.md",
    "SPEC.md",
    "addon/API-EVIDENCE.md",
    "addon/GUIDE.md",
    "addon/QA.md",
    "addon/QA.spec.md",
    "addon/README.md",
    "addon/SYNC.md",
    "addon/TigerQuartermaster/Libs/README.md",
    "apps/agent/Agent.spec.md",
    "apps/agent/README.md",
    "apps/bot/skills/loot-guide.md",
    "apps/bot/skills/shared/evidence.md",
    "apps/bot/skills/system/live-night-summary.md",
    "apps/bot/src/domain/RaidRecords.spec.md",
    "apps/bot/test/core/sim/FINDINGS.md",
    "apps/bot/test/fixtures/blizzard-december-10-raid-adjustments.md",
    "apps/bot/test/fixtures/google-sheets/README.md",
    "apps/site/src/content/terms.md",
    "docs/garden.md",
    "packages/core/src/discord/Discord.spec.md",
    "spec/README.md",
    "spec/lifecycle/README.md",
    "tools/coherence/README.md",
    "tools/conformance/UPSTREAM.md",
    "tools/qm-uploader/internal/Uploader.spec.md",
  ];

  for (const file of allowed) {
    assert.deepEqual(rulesHit({ [file]: "# Title\n" }), [], file);
  }
});

test("mutating repo.text or repo.files in place between checkDocs calls immediately detects broken links", () => {
  const text = new Map<string, string>(Object.entries({ ...BASE, "docs/a.md": "See [ok](real.md).\n" }));
  const files = [...text.keys()];
  const repo: Repo = { files, text };

  assert.deepEqual(checkDocs(repo), []);

  text.set("docs/a.md", "See [bad](gone.md).\n");
  assert.deepEqual(checkDocs(repo).map((item) => item.rule), ["link"]);

  text.set("docs/a.md", "See [ok](real.md).\n");
  assert.deepEqual(checkDocs(repo), []);

  const realIdx = files.indexOf("docs/real.md");
  files.splice(realIdx, 1);
  text.delete("docs/real.md");

  assert.deepEqual(checkDocs(repo).map((item) => item.rule), ["link"]);
});
