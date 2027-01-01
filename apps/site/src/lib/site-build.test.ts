import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import ts from "typescript";
import { looseStruct, positiveInt } from "@tiger/core/schema";
import { publicRosterSchema } from "@tiger/core/public-roster";
import { ADDON_FEATURES } from "@tiger/core/addon-features";
import { applicationCopy, questions } from "@tiger/core/application";
import { loadCopy, text } from "./copy.ts";
import { roleGroups } from "./roles.ts";
import roster from "../data/roster.json" with { type: "json" };
import { siteCssHref } from "@tiger/ui";
import { siteCss } from "@tiger/ui/styles";

const decodePublicRoster = Schema.decodeUnknownSync(publicRosterSchema);

const decodeAddress = Schema.decodeUnknownSync(Schema.Struct({ port: positiveInt }));

const decodeKnowledge = Schema.decodeUnknownSync(Schema.Array(looseStruct({ url: Schema.String })));

const RECRUITING_TEXT = [/open roles/iu, /\bwe need\b/iu, /still need/iu, /\d+ open\b/iu, /roster is full/iu, /no openings/iu, /role is filled/iu, /founding seats/iu, /seats filled/iu];

const DOCUMENT_SCRIPT_LIMIT = 16_000;

const EVENTS_SCRIPT_LIMIT = 296_000;

const ACTIVITY_SCRIPT_LIMIT = 448_000;

function relativeStaticImports(file: string, content: string): string[] {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const specifiers: string[] = [];

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const { moduleSpecifier } = statement;

    if (moduleSpecifier === undefined || !ts.isStringLiteral(moduleSpecifier)) continue;
    const target = moduleSpecifier.text;

    if ((target.startsWith("./") || target.startsWith("../")) && (target.endsWith(".js") || target.endsWith(".mjs"))) {
      specifiers.push(resolve(dirname(file), target));
    }
  }

  return specifiers;
}

async function staticChunkBytes(...entries: string[]) {
  const seen = new Set<string>();
  const pending = entries.map(entry => resolve(entry));
  let raw = 0;
  let gzip = 0;

  while (pending.length > 0) {
    const file = pending.pop();

    if (file === undefined || seen.has(file)) continue;
    seen.add(file);

    const content = await readFile(file);
    raw += content.byteLength;
    gzip += gzipSync(content).byteLength;

    for (const target of relativeStaticImports(file, content.toString("utf8"))) {
      if (!seen.has(target)) pending.push(target);
    }
  }

  return { raw, gzip };
}

test("the built website shows no recruiting text and keeps the apply button", async context => {
  let currentRoster = decodePublicRoster(roster);

  const progress = { raids: [{
    id: 1, starts_at: "2026-12-17T02:00:00Z", ends_at: "2026-12-17T04:00:00Z", instance: "Test raid", status: "done",
    bosses: [
      { boss: "First boss", position: 1, status: "killed", pulls: 1, killed_at: "2026-12-17T02:45:00Z" },
      { boss: "Second boss", position: 2, status: "killed", pulls: 2, killed_at: null },
    ],
  }] };

  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(
      Match.value(request.url).pipe(
        Match.when("/public/roster.json", () => currentRoster),
        Match.when("/public/progress.json", () => progress),
        Match.when("/public/prized.json", () => ({ revision: 0, prized: [] })),
        Match.orElse(() => ({
          loot: [
            {
              item_id: 1001,
              item_name: "Astral Veil",
              boss: null,
              character_first_name: "Rook",
              character_last_name: "Dale",
              raid_date: "2026-12-17T02:30:00Z",
              reason: "Quartermaster: Wins: highest credit. main group, 5 claimants. The addon saw the delivery.",
              kind: "need",
            },
            {
              item_id: 1002,
              item_name: "Oath of Elune",
              boss: null,
              character_first_name: "Moss",
              character_last_name: "Vale",
              raid_date: "2026-12-14T02:15:00Z",
              reason: "Quartermaster: Wins: the only claim in its group, so the item is free. No credit or turn changes. main group, 1 claimant. The addon saw the delivery.",
              kind: "need",
            },
          ],
        })),
      ),
    ));
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = decodeAddress(server.address());
  const site = fileURLToPath(new URL("../../", import.meta.url));

  async function build() {
    await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../../../../node_modules/astro/bin/astro.mjs", import.meta.url)), "build"], {
      cwd: site, env: { ...process.env, PUBLIC_WORKER_URL: `http://127.0.0.1:${address.port}` }, timeout: 60_000,
    });
  }

  try {
    await build();
    const raiding = await readFile(`${site}/dist/raiding.html`, "utf8");
    assert.ok(raiding.includes('<time datetime="2026-12-17T02:45:00Z">Dec 16, 2026</time>'), "The kill date uses the guild time zone.");
    assert.ok(raiding.includes("<dt>Second boss</dt><dd>—</dd>"), "A missing kill date has a dash.");

    const sitemap = await readFile(`${site}/dist/sitemap.xml`, "utf8");
    const listed = Array.from(sitemap.matchAll(/<loc>https:\/\/tigerteam\.gg\/([^<]*)<\/loc>/gu), match => match[1] || "index");

    assert.ok(listed.length > 7);

    await Promise.all(listed.map(path => stat(`${site}/dist/${path}.html`)));

    const pages = ["index.html", "team.html", "raiding.html", "kb.json", ...(await readdir(`${site}/dist/roles`)).map(name => `roles/${name}`)];

    async function checkPages() {
      for (const page of pages) {
        const file = await readFile(`${site}/dist/${page}`, "utf8");
        const content = page === "kb.json" ? JSON.stringify(decodeKnowledge(JSON.parse(file)).filter(section => !section.url.startsWith("/loot"))) : file;

        for (const pattern of RECRUITING_TEXT) assert.doesNotMatch(content, pattern, `${page} has no text that matches ${pattern}`);
      }
    }

    await checkPages();

    currentRoster = decodePublicRoster({ ...roster, characters: [{ first_name: "Test", last_name: "Player", class: "shaman", spec: "restoration", role: "healer", rank: "raider", crew: "onyx" }] });
    await build();

    await checkPages();

    const indexHtml = await readFile(`${site}/dist/index.html`, "utf8");
    assert.match(indexHtml, /<link rel="preload" as="image" href="\/images\/astra\/summit-ink\.webp\?v=2" type="image\/webp" media="\(width &gt; 768px\)" fetchpriority="high">/u, "desktop hero preload targets versioned desktop WebP without a fractional-width gap");
    assert.match(indexHtml, /<link rel="preload" as="image" href="\/images\/astra\/summit-ink-960\.webp\?v=2" type="image\/webp" media="\(max-width: 768px\)" fetchpriority="high">/u, "mobile hero preload targets versioned 960px WebP");
    assert.match(indexHtml, /class="apply" href="\/apply"/u);
    assert.match(indexHtml, /data-next-night data-state="none"/u, "static home raid band uses neutral state instead of flashing an old date");
    assert.doesNotMatch(indexHtml, /December 9/u, "static home does not flash the expired first raid date");
    assert.match(indexHtml, /A night with us/u, "home uses people-first night copy instead of repeated logistics");
    assert.doesNotMatch(indexHtml, /Invites start at 7:45/u, "home omits repeated invite/pull/stop logistics");
    assert.doesNotMatch(indexHtml, /raid-line-crews|Needs \d/u, "home omits crew Needs readout");
    assert.match(indexHtml, /class="more-link addon-more"><a class="more" href="\/addon">/u, "home addon showcase links to full /addon guide");

    for (const tabId of ["loot", "raid-tools", "professions", "work-orders", "events", "profile-guild", "flight-hud"]) {
      assert.match(indexHtml, new RegExp(`id="addon-tab-${tabId}"`, "u"), `home addon showcase renders ${tabId} tab`);
    }

    assert.match(raiding, /7:45 pm Central/u, "How we raid keeps raid logistics");

    const teamHtml = await readFile(`${site}/dist/team.html`, "utf8");
    const openPosIndex = teamHtml.indexOf("open-positions-title");
    const guildRolesIndex = teamHtml.indexOf("guild-roles-title");
    assert.ok(openPosIndex > 0 && guildRolesIndex > 0 && openPosIndex < guildRolesIndex, "Open positions appear above Guild roles on the Team page");
    assert.doesNotMatch(teamHtml, /Needs \d/u, "Team page omits crew Needs readout");
    assert.match(teamHtml, /class="crew-tally" aria-hidden="true">1\/5<\/p>/u, "Healers keep fixed 1/5 tally");
    assert.doesNotMatch(teamHtml, /class="crew-tally" aria-hidden="true">\d+\/8<\/p>/u, "Melee tally has no /8 denominator");

    const builtHtmlPages = [
      "index.html", "team.html", "raiding.html", "loot.html", "loot-system.html",
      "loot-system/rules.html", "events.html", "activity.html", "report.html", "404.html",
      ...(await readdir(`${site}/dist/roles`)).map(name => `roles/${name}`),
    ];

    for (const builtPage of builtHtmlPages) {
      const builtHtml = await readFile(`${site}/dist/${builtPage}`, "utf8");
      assert.doesNotMatch(builtHtml, /·|&middot;|&#183;|&#xb7;/iu, `${builtPage} renders zero middots`);
    }

    for (const staleCheck of [indexHtml, raiding, teamHtml, applicationCopy["position.help"], applicationCopy["teams.question"]]) {
      assert.doesNotMatch(staleCheck, /\b(?:in|from) the new year\b/iu, "timeless crew copy contains no 'new year' phrasing");
    }

    const siteCopy = await loadCopy();
    assert.equal(applicationCopy["position.help"], text(siteCopy, "apply.position.help"), "live application position help matches site-copy.md");

    const lootHtml = await readFile(`${site}/dist/loot.html`, "utf8");
    assert.match(lootHtml, /class="loot-night"/u, "loot log groups items by raid night");
    assert.match(lootHtml, /<colgroup><col class="loot-col-item"><col class="loot-col-to"><col class="loot-col-kind"><col class="loot-col-reason"><\/colgroup>/u, "loot log renders fixed alignment columns");
    assert.match(lootHtml, /Wednesday, December 16, 2026/u, "loot log shows raid night heading in guild time");
    assert.match(lootHtml, /Highest credit of 5 claims/u, "loot log shortens verbose Quartermaster reasons");
    assert.match(lootHtml, /Only claim, so it was free/u, "loot log shortens free uncontested reasons");
    assert.doesNotMatch(lootHtml, /<th scope="col">Boss<\/th>/u, "loot log hides Boss column when no rows have boss data");
    assert.doesNotMatch(lootHtml, /<aside class="rail"/u, "loot log expands to full width without an empty side rail");

    const lootSystemHtml = await readFile(`${site}/dist/loot-system.html`, "utf8");
    assert.doesNotMatch(lootSystemHtml, /classList\.add\(["']qm-motion["']\)/u, "loot-system does not inline-hide sections when scripts fail or are disabled");

    const positions = questions.find(question => question.key === "position")?.choices ?? [];

    for (const slug of roleGroups.flat()) {
      const page = await readFile(`${site}/dist/roles/${slug}.html`, "utf8");
      const position = positions.find(choice => choice.value === slug);
      const link = `/apply?role=${encodeURIComponent(slug)}`;

      assert.equal(page.includes(link), position !== undefined, `${slug} has a role-specific application link only when open`);
    }

    async function pageScripts(page: string) {
      const html = await readFile(join(site, "dist", page + ".html"), "utf8");
      const scripts: string[] = [];

      for (const match of html.matchAll(/<script\b[^>]*\bsrc="(\/_astro\/[^"]+\.js)"/gu)) {
        if (match[1]) scripts.push(join(site, "dist", match[1]));
      }

      assert.ok(scripts.length > 0, `Missing scripts on ${page}`);

      return staticChunkBytes(...scripts);
    }

    const document = await pageScripts("team");
    const events = await pageScripts("events");
    const activity = await pageScripts("activity");

    for (const [page, bytes] of Object.entries({ document, events, activity })) {
      context.diagnostic(`${page} loads ${bytes.raw} bytes of JavaScript (${bytes.gzip} with gzip).`);
    }

    assert.ok(document.raw < DOCUMENT_SCRIPT_LIMIT, `the shared page script and its static imports stay under ${DOCUMENT_SCRIPT_LIMIT} bytes (got ${document.raw})`);

    assert.ok(events.raw < EVENTS_SCRIPT_LIMIT, `Events must load less than ${EVENTS_SCRIPT_LIMIT} bytes of scripts (got ${events.raw})`);
    assert.ok(activity.raw < ACTIVITY_SCRIPT_LIMIT, `Activity must load less than ${ACTIVITY_SCRIPT_LIMIT} bytes of scripts (got ${activity.raw})`);

    assert.equal(await readFile(`${site}/dist${siteCssHref}`, "utf8"), siteCss);

    for (const page of ["index.html", "team.html", "loot-system.html", "roles/tank.html", "404.html"]) {
      const html = await readFile(`${site}/dist/${page}`, "utf8");

      assert.ok(html.includes(`<link rel="stylesheet" href="${siteCssHref}">`), page);
      assert.equal(html.includes(siteCss.slice(0, 200)), false, `${page} has no inline copy of the site CSS`);
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("staticChunkBytes sums transitive static imports once and skips dynamic imports", async () => {
  const folder = await mkdtemp(join(tmpdir(), "tiger-site-chunks-"));

  try {
    await writeFile(join(folder, "entry.js"), 'import{a}from"./mid.js";import"./side.js";import{s}from"./shared.js";const text="import \\"./fake.js\\"";export function load(){return[a,s,text,import("./lazy.js")];}');
    await writeFile(join(folder, "mid.js"), 'export{s as a}from"./shared.js";import"./deep.js";');
    await writeFile(join(folder, "side.js"), 'import"./entry.js";console.log("ok");');
    await writeFile(join(folder, "shared.js"), "export const s=1;");
    await writeFile(join(folder, "deep.js"), "console.log(2);");
    await writeFile(join(folder, "lazy.js"), "x".repeat(DOCUMENT_SCRIPT_LIMIT));

    let expected = 0;

    for (const name of ["entry.js", "mid.js", "side.js", "shared.js", "deep.js"]) {
      expected += (await stat(join(folder, name))).size;
    }

    const bytes = await staticChunkBytes(join(folder, "entry.js"), join(folder, "side.js"));

    assert.equal(bytes.raw, expected);
    await writeFile(join(folder, "deep.js"), "x".repeat(DOCUMENT_SCRIPT_LIMIT));
    assert.ok((await staticChunkBytes(join(folder, "entry.js"))).raw >= DOCUMENT_SCRIPT_LIMIT);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("ready addon screenshots have both sizes", async () => {
  for (const feature of ADDON_FEATURES) {
    for (const shot of feature.shots.filter(item => item.ready)) {
      for (const suffix of ["", "-600", ...(shot.fullWidth === undefined ? [] : ["-full"])]) {
        const file = new URL(`../../public/images/addon/${shot.file}${suffix}.webp`, import.meta.url);

        assert.ok((await stat(file)).isFile(), file.pathname);
      }
    }
  }
});

test("astra background art ships versioned desktop and 960px mobile WebP variants", async () => {
  const astraCss = await readFile(new URL("../styles/astra.css", import.meta.url), "utf8");
  const mobileMedia = /@media\s*\(max-width:\s*768px\)\s*\{([\s\S]*?)\n\}/u.exec(astraCss)?.[1] ?? "";

  assert.ok(mobileMedia.length > 0, "astra.css defines a @media (max-width: 768px) block");

  for (const base of ["summit-ink", "campfire-ink", "orgrimmar-ink", "hyjal-ink"]) {
    const desktopFile = new URL(`../../public/images/astra/${base}.webp`, import.meta.url);
    const mobileFile = new URL(`../../public/images/astra/${base}-960.webp`, import.meta.url);

    assert.ok((await stat(desktopFile)).isFile(), desktopFile.pathname);
    assert.ok((await stat(mobileFile)).isFile(), mobileFile.pathname);
    assert.equal(astraCss.includes(`/images/astra/${base}.webp?v=2`), true, `${base}.webp uses ?v=2`);
    assert.equal(astraCss.includes(`/images/astra/${base}.webp')`), false, `${base}.webp has no unversioned URL`);
    assert.equal(mobileMedia.includes(`/images/astra/${base}-960.webp?v=2`), true, `${base}-960.webp?v=2 is served under max-width: 768px`);
  }

  const indexAstro = await readFile(new URL("../pages/index.astro", import.meta.url), "utf8");
  const desktopMedia = /href="\/images\/astra\/summit-ink\.webp\?v=2"[^>]*media="([^"]+)"/u.exec(indexAstro)?.[1] ?? "";
  const mobilePreloadMedia = /href="\/images\/astra\/summit-ink-960\.webp\?v=2"[^>]*media="([^"]+)"/u.exec(indexAstro)?.[1] ?? "";

  assert.equal(desktopMedia, "(width > 768px)");
  assert.equal(mobilePreloadMedia, "(max-width: 768px)");

  const matchesMedia = (query: string, width: number): boolean => {
    const gt = /^\(width\s*>\s*(\d+(?:\.\d+)?)px\)$/u.exec(query);

    if (gt) return width > Number(gt[1]);

    const max = /^\(max-width:\s*(\d+(?:\.\d+)?)px\)$/u.exec(query);

    if (max) return width <= Number(max[1]);

    const min = /^\(min-width:\s*(\d+(?:\.\d+)?)px\)$/u.exec(query);

    if (min) return width >= Number(min[1]);

    return false;
  };

  for (const [width, expected] of [[768, "mobile"], [768.5, "desktop"], [769, "desktop"]] as const) {
    assert.equal(matchesMedia(desktopMedia, width), expected === "desktop", `desktop preload at ${width}px`);
    assert.equal(matchesMedia(mobilePreloadMedia, width), expected === "mobile", `mobile preload at ${width}px`);
  }
});
