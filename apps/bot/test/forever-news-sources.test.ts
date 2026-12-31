import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTENT_LIMIT, ICY_FOREVER_URL, parseForeverChangesNews, parseIcyForeverNews, parsePatchbotFeed } from "../src/patchbot-feed.ts";
import { runPatchbot } from "../src/patchbot-jobs.ts";
import { changesEntry, changesPage, feed, feedItem, icyList, icyPost, patchbotFixture } from "./patchbot-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run } from "./run-effect.ts";

const WITH_CONTENT = (body: string) => feedItem(1).replace("</item>", `<content:encoded><![CDATA[${body}]]></content:encoded></item>`);

test("Wowhead keeps structured headings, lists, and paragraph breaks from content:encoded", () => {
  const html = "Lead.<p>The <b>Tier 1</b> set &amp; loot.<br>Second line.</p>"
    + "<h2>Hyjal Summit</h2><h3>Overall Damage 95th Percentile</h3>"
    + "<ul><li>Warlocks top damage.</li><li>Shamans bring totems.</li></ul>"
    + "<h2>   </h2><script>alert(1)</script><style>.x{color:red}</style>"
    + "<p>Done. Continue reading »</p>";

  const [item] = parsePatchbotFeed(feed(WITH_CONTENT(html)));

  assert.equal(
    item?.content,
    "Lead.\n\nThe Tier 1 set & loot.\nSecond line.\n\n## Hyjal Summit\n\n### Overall Damage 95th Percentile\n\n- Warlocks top damage.\n- Shamans bring totems.\n\nDone.",
  );
  assert.equal(item?.summary, "News & updates.", "the short summary is unchanged");
});

test("an item without content:encoded has empty text, and a long text is cut safely at the limit without bisecting surrogates", () => {
  assert.equal(parsePatchbotFeed(feed(feedItem(1)))[0]?.content, "");
  assert.equal(parsePatchbotFeed(feed(WITH_CONTENT(`<p>${"word ".repeat(5_000)}</p>`)))[0]?.content.length, CONTENT_LIMIT);

  const surrogateBoundary = `<p>${"a".repeat(CONTENT_LIMIT - 1)}🐯tail</p>`;
  const truncated = parsePatchbotFeed(feed(WITH_CONTENT(surrogateBoundary)))[0]?.content ?? "";

  assert.equal(truncated.length, CONTENT_LIMIT - 1);
  assert.equal(truncated, "a".repeat(CONTENT_LIMIT - 1));
});

test("Icy Veins asks for the content field and keeps structured headings and paragraphs", () => {
  assert.match(ICY_FOREVER_URL, /_fields=[^&]*\bcontent\b/u);

  const post = {
    ...icyPost(1),
    content: { rendered: "<h1>Raids</h1><h4>Boss Tuning</h4><ul><li>Karazhan-level &amp; no addons.</li></ul><p>Read more.</p>" },
  };

  const [item] = parseIcyForeverNews(icyList(post));

  assert.equal(item?.content, "## Raids\n\n### Boss Tuning\n\n- Karazhan-level & no addons.\n\nRead more.");
  assert.equal(parseIcyForeverNews(icyList(icyPost(2)))[0]?.content, "", "a post without content still parses");
});

test("an inline tag does not split a word or move punctuation, and a table cell still separates words", () => {
  const sentence = '<span class="dropcap">A</span>nother wave of <a href="/npc">Winter Reveler</a>s.</p>'
    + '<p><strong>Note</strong>: bring <a href="/item">Arcanums</a>, &lt;b&gt;Dread&lt;/b&gt;naught too.</p>'
    + "<table><tr><td>Foo</td><td>Bar</td></tr></table>";

  const post = {
    ...icyPost(1),
    title: { rendered: "<em>Winter Reveler</em>s return" },
    excerpt: { rendered: `<p>${sentence}` },
    content: { rendered: `<h2><span>A</span>nother <a href="/e">Reveler</a>s event</h2><p>${sentence}` },
  };

  const [item] = parseIcyForeverNews(icyList(post));

  assert.equal(item?.title, "Winter Revelers return");
  assert.equal(item?.summary, "Another wave of Winter Revelers. Note: bring Arcanums, Dreadnaught too. Foo Bar");
  assert.equal(item?.content, "## Another Revelers event\n\nAnother wave of Winter Revelers.\n\nNote: bring Arcanums, Dreadnaught too.\n\nFoo Bar");
});

test("ForeverChanges keeps side by side labels apart, because only its style sheet separates them", () => {
  const row = '<div role="row"><span class="pn-rc-boss">Chillhowl</span><span role="cell"><span class="pn-rc-num">−14%</span></span>'
    + '<span role="cell"><span class="pn-rc-num">−10%</span></span><!-- --><span>Blizzard</span></div>';

  const [item] = parseForeverChangesNews(changesPage(changesEntry("hotfix-2026-10-04", "2026-10-04", "Hotfix", `The <a href="/w">Wild</a>s. </p>${row}<p>End.`)));

  assert.ok(item?.content.startsWith("The Wilds.\n\nChillhowl −14% −10% Blizzard\n\nEnd."), item?.content);
});

test("ForeverChanges keeps inline word formatting whole and separates adjacent CSS labels in both summary and content", () => {
  const summaryHtml = '<span>A</span><em>nother</em> update: <span>Items</span><span>2</span> '
    + '<span class="pn-rc-boss">Chillhowl</span><span role="cell"><span class="pn-rc-num">−14%</span></span>'
    + '<span role="cell"><span class="pn-rc-num">−10%</span></span><span>Blizzard</span> '
    + '<span class="pn-rc-boss">Frost</span><!-- --><span>Nova</span>';

  const [item] = parseForeverChangesNews(changesPage(changesEntry("hotfix-2026-10-05", "2026-10-05", "Hotfix", summaryHtml)));

  assert.equal(item?.summary, "Another update: Items 2 Chillhowl −14% −10% Blizzard Frost Nova talents");
  assert.ok(
    item?.content.startsWith("Another update: Items 2 Chillhowl −14% −10% Blizzard Frost Nova talents"),
    item?.content,
  );
});

test("ForeverChanges keeps the whole entry text, not only the first 300 characters", () => {
  const long = "A long note. ".repeat(60);
  const [item] = parseForeverChangesNews(changesPage(changesEntry("hotfix-2026-10-04", "2026-10-04", "Hotfix", long)));

  assert.equal(item?.summary.length, 300);
  assert.ok((item?.content.length ?? 0) > 700, "the full text is kept");
  assert.ok(item?.content.startsWith("A long note."));
});

test("ForeverChanges keeps structured headings and bullet points in the folds of an entry", () => {
  const folds = 'Try these changes in the talent tree: <a href="/talents/druid">Druid</a>.</p><p>A hotfix to the client.</p>'
    + '<div class="bt-notes pn-notes"><div><div class="pn-folds"><details class="bt-note-class pn-fold" data-class="druid"><summary><img src="/icon/druid.jpg" alt=""/><span>Druid</span></summary>'
    + '<h4 class="pn-spec">Restoration</h4><ul class="pn-lines"><li class="is-wording"><svg role="img" aria-label="Changes"><title>Changes</title><path d="M6 2Z"></path></svg>'
    + '<span class="pn-line"><a href="/talents/druid#t=swiftmend">Swiftmend</a>: <!-- -->Its tooltip no longer says it consumes the effect.</span></li></ul></details></div></div></div>';

  const page = changesPage(
    `<li id="hotfix-2026-11-09"><div class="bt-build-id"><h2><time dateTime="2026-11-09">November 9, 2026</time></h2><span class="pn-version">Hotfix</span></div><div class="bt-build-body"><p>${folds}</div></li>`,
    changesEntry("hotfix-2026-11-08", "2026-11-08", "Hotfix", "Dungeon experience."),
  );

  const [first, second] = parseForeverChangesNews(page);

  assert.equal(first?.summary, "Try these changes in the talent tree: Druid.", "the short summary is still the first paragraph");
  assert.equal(
    first?.content,
    "Try these changes in the talent tree: Druid.\n\nA hotfix to the client.\n\nDruid\n\n### Restoration\n\n- Changes Swiftmend: Its tooltip no longer says it consumes the effect.",
  );
  assert.ok(second?.content.startsWith("Dungeon experience."), "the next entry does not run into the one before it");
  assert.ok(!(first?.content.includes("Dungeon") ?? true));
});

test("the poll saves the article text with the item", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed(feed(WITH_CONTENT("Full <b>text</b> of the story.")));
  await run(at.env, runPatchbot(at.env, "2026-10-03T22:00:00.000Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));

  assert.equal(at.database.prepare("SELECT content FROM patchbot_items WHERE id = '1'").get()?.["content"], "Full text of the story.");
});

test("re-polling refreshes title, summary, and content on existing posted and skipped items across all sources without changing delivery state or re-posting", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());

  const initAt = "2026-10-03T20:00:00.000Z";
  const createdPosted = "2026-10-03T19:30:00.000Z";
  const createdSkipped = "2026-10-03T18:30:00.000Z";

  at.database.prepare("UPDATE patchbot_state SET initialized_at = ?, backfilled_at = ? WHERE id = 1").run(initAt, initAt);
  at.database.prepare("UPDATE patchbot_sources SET initialized_at = ? WHERE source IN ('icy-veins', 'foreverchanges')").run(initAt);

  const seed = at.database.prepare(`
    INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, result_ref, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  seed.run("101", "Old Wowhead posted", "Old summary.", "", "https://www.wowhead.com/news=101/old", "2026-10-03T21:00:00.000Z", "posted", "300000000000000010:9001", createdPosted);
  seed.run("102", "Old Wowhead skipped", "Old skipped summary.", "", "https://www.wowhead.com/news=102/old", "2026-10-03T19:00:00.000Z", "skipped", null, createdSkipped);
  seed.run("icy-201", "Old Icy posted", "Old icy summary.", "", "https://www.icy-veins.com/wow-forever/news/old-201/", "2026-10-03T21:05:00.000Z", "posted", "300000000000000010:9002", createdPosted);
  seed.run("icy-202", "Old Icy skipped", "Old icy skipped.", "", "https://www.icy-veins.com/wow-forever/news/old-202/", "2026-10-02T19:00:00.000Z", "skipped", null, createdSkipped);
  seed.run("fc-hotfix-2026-10-03", "Old Changes posted", "Old changes summary.", "", "https://foreverchanges.pro/patch-notes#hotfix-2026-10-03", "2026-10-03T12:00:00.000Z", "posted", "300000000000000010:9003", createdPosted);
  seed.run("fc-hotfix-2026-10-02", "Old Changes skipped", "Old changes skipped.", "", "https://foreverchanges.pro/patch-notes#hotfix-2026-10-02", "2026-10-02T12:00:00.000Z", "skipped", null, createdSkipped);

  const wowheadPosted = feedItem(101, "Forever", "2026-10-03T22:10:00Z", "Updated Wowhead posted")
    .replace("<p>News &amp; updates.</p>", "<p>Updated Wowhead summary.</p>")
    .replace("</item>", "<content:encoded><![CDATA[<h2>Raid Tuning</h2><ul><li>Boss health reduced.</li></ul>]]></content:encoded></item>");

  const wowheadSkipped = feedItem(102, "Forever", "2026-10-03T22:15:00Z", "Updated Wowhead skipped")
    .replace("<p>News &amp; updates.</p>", "<p>Updated skipped summary.</p>")
    .replace("</item>", "<content:encoded><![CDATA[<p>Richer skipped body.</p>]]></content:encoded></item>");

  const icyPosted = {
    ...icyPost(201, [2910], "2026-10-03T22:10:00", "new-slug-201"),
    title: { rendered: "Updated Icy posted" },
    excerpt: { rendered: "<p>Updated icy summary.</p>" },
    content: { rendered: "<h2>Class Notes</h2><p>Full icy body.</p>" },
  };

  const icySkipped = {
    ...icyPost(202, [2910], "2026-10-03T22:15:00", "new-slug-202"),
    title: { rendered: "Updated Icy skipped" },
    excerpt: { rendered: "<p>Updated icy skipped summary.</p>" },
    content: { rendered: "<p>Richer icy skipped body.</p>" },
  };

  await at.setFeed(feed(wowheadPosted, wowheadSkipped), 200, "wowhead");
  await at.setFeed(icyList(icyPosted, icySkipped), 200, "icy-veins");
  await at.setFeed(changesPage(
    changesEntry("hotfix-2026-10-03", "2026-10-03", "Hotfix", "Updated hotfix details."),
    changesEntry("hotfix-2026-10-02", "2026-10-02", "Hotfix", "Updated skipped hotfix details."),
  ), 200, "foreverchanges");

  await run(at.env, runPatchbot(at.env, "2026-10-03T22:20:00.000Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));

  assert.equal(at.posts().length, 0, "re-polling existing posted and skipped items must post zero Discord messages");

  const readRow = (id: string) => ({ ...at.database.prepare(
    "SELECT title, summary, content, url, published_at, state, result_ref, created_at FROM patchbot_items WHERE id = ?",
  ).get(id) });

  assert.deepEqual(readRow("101"), {
    title: "Updated Wowhead posted",
    summary: "Updated Wowhead summary.",
    content: "## Raid Tuning\n\n- Boss health reduced.",
    url: "https://www.wowhead.com/news=101/old",
    published_at: "2026-10-03T21:00:00.000Z",
    state: "posted",
    result_ref: "300000000000000010:9001",
    created_at: createdPosted,
  });
  assert.deepEqual(readRow("102"), {
    title: "Updated Wowhead skipped",
    summary: "Updated skipped summary.",
    content: "Richer skipped body.",
    url: "https://www.wowhead.com/news=102/old",
    published_at: "2026-10-03T19:00:00.000Z",
    state: "skipped",
    result_ref: null,
    created_at: createdSkipped,
  });
  assert.deepEqual(readRow("icy-201"), {
    title: "Updated Icy posted",
    summary: "Updated icy summary.",
    content: "## Class Notes\n\nFull icy body.",
    url: "https://www.icy-veins.com/wow-forever/news/old-201/",
    published_at: "2026-10-03T21:05:00.000Z",
    state: "posted",
    result_ref: "300000000000000010:9002",
    created_at: createdPosted,
  });
  assert.deepEqual(readRow("icy-202"), {
    title: "Updated Icy skipped",
    summary: "Updated icy skipped summary.",
    content: "Richer icy skipped body.",
    url: "https://www.icy-veins.com/wow-forever/news/old-202/",
    published_at: "2026-10-02T19:00:00.000Z",
    state: "skipped",
    result_ref: null,
    created_at: createdSkipped,
  });
  assert.deepEqual(readRow("fc-hotfix-2026-10-03"), {
    title: "ForeverChanges: Hotfix, October 3, 2026",
    summary: "Updated hotfix details. talents",
    content: "Updated hotfix details. talents\n\n- Line",
    url: "https://foreverchanges.pro/patch-notes#hotfix-2026-10-03",
    published_at: "2026-10-03T12:00:00.000Z",
    state: "posted",
    result_ref: "300000000000000010:9003",
    created_at: createdPosted,
  });
  assert.deepEqual(readRow("fc-hotfix-2026-10-02"), {
    title: "ForeverChanges: Hotfix, October 3, 2026",
    summary: "Updated skipped hotfix details. talents",
    content: "Updated skipped hotfix details. talents\n\n- Line",
    url: "https://foreverchanges.pro/patch-notes#hotfix-2026-10-02",
    published_at: "2026-10-02T12:00:00.000Z",
    state: "skipped",
    result_ref: null,
    created_at: createdSkipped,
  });
});
