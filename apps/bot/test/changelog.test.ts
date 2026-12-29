import { runChangelog, T, fakeDiscord, setup } from "./changelog-fixture.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, withHiddenMarker } from "@tiger/core/discord";
import { BOT_VERSION as LIGHT_BOT_VERSION } from "../src/bot-version.ts";
import { ADDON_VERSION, addonVersionOf, BOT_VERSION, botVersionOf, RELEASES, releaseId, releaseMessage, releaseTitle, type Release } from "../src/release-notes.ts";

const TWO: readonly Release[] = [
  { version: "1.1.0", date: "2026-11-02", improved: ["Raid reminders are shorter."] },
  { version: "1.0.0", date: "2026-10-26", added: ["You can talk to the bot."] },
];

function isNewer(a: string, b: string): boolean {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  const place = left.findIndex((part, index) => part !== right[index]);

  return place >= 0 && (left[place] ?? 0) > (right[place] ?? 0);
}

const allLines = (release: Release) => [...release.added ?? [], ...release.improved ?? [], ...release.fixed ?? [], ...release.removed ?? []];

test("release notes are unique, dated, in order for each product, and written for members", () => {
  const ids = RELEASES.map(releaseId);

  assert.equal(new Set(ids).size, ids.length);
  assert.equal(LIGHT_BOT_VERSION, BOT_VERSION, "bot-version.ts matches release-notes.ts BOT_VERSION");
  assert.equal(RELEASES.map(botVersionOf).filter(version => version !== undefined).at(-1), "1.0.0");

  for (const pick of [botVersionOf, addonVersionOf]) {
    const versions = RELEASES.map(pick).filter(version => version !== undefined);

    for (const [index, version] of versions.entries()) {
      assert.match(version, /^\d+\.\d+\.\d+$/u);
      const older = versions[index + 1];

      if (older !== undefined) assert.ok(isNewer(version, older), `${version} must be newer than ${older}`);
    }
  }

  for (const release of RELEASES) {
    assert.match(release.date, /^\d{4}-\d{2}-\d{2}$/u);
    assert.ok(!Number.isNaN(Date.parse(`${release.date}T00:00:00Z`)), release.date);
    const lines = allLines(release);
    assert.ok(lines.length > 0, `${releaseId(release)} has no notes`);

    for (const line of lines) {
      assert.ok(line.trim().length > 0 && line.length <= 300, line);
      assert.doesNotMatch(line, /<@|@everyone|@here/u);
    }

    const { content = "" } = releaseMessage(release);
    assert.ok(withHiddenMarker({ content }, `tiger-team:job:changelog:${releaseId(release)}`).content?.startsWith(content), `${releaseId(release)} is too long for one message`);
  }
});

test("a release post has a heading, the date, and only its non-empty sections", () => {
  const message = releaseMessage({ version: "1.2.3", date: "2026-10-26", added: ["One."], fixed: ["Two.", "Three."] });

  assert.equal(message.content, "## Tiger Team bot 1.2.3\n-# October 26, 2026\n\n**New**\n• One.\n\n**Fixed**\n• Two.\n• Three.");
  assert.deepEqual(message.allowed_mentions, { parse: [] });
});

const BOT_ONLY: Release = { version: "2.40.0", date: "2026-12-14", added: ["**Discord bot:** One."] };

const ADDON_ONLY: Release = { product: "addon", version: "0.15.0", date: "2026-12-14", improved: ["Two."] };

const BOTH: Release = { product: "both", version: "2.40.1", addon: "0.15.1", date: "2026-12-15", fixed: ["**Discord bot:** Three.", "**Addon:** Four."] };

test("each product has its own title, version and release ID, and a legacy release keeps its own", () => {
  assert.equal(releaseTitle(BOT_ONLY), "Tiger Team bot 2.40.0");
  assert.equal(releaseTitle({ ...BOT_ONLY, product: "bot" }), "Tiger Team bot 2.40.0");
  assert.equal(releaseTitle(ADDON_ONLY), "Tiger Team addon 0.15.0");
  assert.equal(releaseTitle(BOTH), "Tiger Team bot 2.40.1 and addon 0.15.1");
  assert.deepEqual([BOT_ONLY, ADDON_ONLY, BOTH].map(releaseId), ["2.40.0", "addon-0.15.0", "2.40.1"]);
  assert.deepEqual([BOT_ONLY, ADDON_ONLY, BOTH].map(botVersionOf), ["2.40.0", undefined, "2.40.1"]);
  assert.deepEqual([BOT_ONLY, ADDON_ONLY, BOTH].map(addonVersionOf), [undefined, "0.15.0", "0.15.1"]);
  assert.match(releaseMessage(ADDON_ONLY).content ?? "", /^## Tiger Team addon 0\.15\.0\n-# December 14, 2026\n\n\*\*Improved\*\*\n• Two\.$/u);
  assert.match(releaseMessage(BOTH).content ?? "", /^## Tiger Team bot 2\.40\.1 and addon 0\.15\.1\n/u);
});

test("posts made before products keep their ID and text, even when their lines tell about the addon", () => {
  const legacy = RELEASES.find(release => release.version === "2.34.45");

  assert.ok(legacy);
  assert.equal(legacy.product, undefined);
  assert.equal(releaseId(legacy), "2.34.45");
  assert.equal(releaseTitle(legacy), "Tiger Team bot 2.34.45");
  assert.match(releaseMessage(legacy).content ?? "", /^## Tiger Team bot 2\.34\.45\n-# December 13, 2026\n\n\*\*Improved\*\*\n• \*\*Addon 0\.14\.12:\*\* /u);
  assert.ok(RELEASES.every(release => release.product !== "addon" || isNewer(release.version, "0.14.12")), "an addon release continues after the last addon version in a bot release");
});

test("Discord history cannot name an addon version newer than the installed release", () => {
  const toc = readFileSync(new URL("../../../addon/TigerQuartermaster/TigerQuartermaster.toc", import.meta.url), "utf8");

  const installed = /^## Version:\s*(\d+\.\d+\.\d+)\s*$/mu.exec(toc)?.[1];
  assert.ok(installed);
  assert.match(ADDON_VERSION, /^\d+\.\d+\.\d+$/u);
  assert.ok(!isNewer(ADDON_VERSION, installed));
  assert.equal(BOT_VERSION, RELEASES.find(release => release.product !== "addon")?.version);
  assert.notEqual(BOT_VERSION, "");
});

test("addon versions never go back from one release to the next, also in the lines of earlier bot releases", () => {
  let newest: string | undefined;

  for (const release of RELEASES) {
    const named = allLines(release).flatMap(line => /^\*\*Addon (\d+\.\d+\.\d+):\*\*/u.exec(line)?.[1] ?? []);
    const versions = [...named, addonVersionOf(release) ?? []].flat();

    for (const version of versions) {
      if (newest !== undefined) assert.ok(!isNewer(version, newest), `${releaseId(release)}: addon ${version} is newer than ${newest} in a newer release`);
    }

    if (versions.length > 0) newest = versions.reduce((low, version) => (isNewer(low, version) ? version : low));
  }

  assert.ok(newest !== undefined);
});

test("lines in an addon or bot release do not repeat the product that its title names", () => {
  for (const release of RELEASES.filter(item => item.product === "addon")) {
    for (const line of allLines(release)) assert.doesNotMatch(line, /^\*\*(?:Addon|Discord bot)/u, `${releaseId(release)}: the title names the addon: ${line}`);
  }
});

test("with no channel set, nothing posts", async () => {
  const { env, posted } = setup(null);
  const fake = fakeDiscord();

  await runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO);

  assert.deepEqual(fake.posts, []);
  assert.deepEqual(posted(), []);
});

test("each release posts once as a new message, oldest first", async () => {
  const { env, posted } = setup();
  const fake = fakeDiscord();

  await runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO);
  await runChangelog(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO);

  assert.equal(fake.posts.length, 2);
  assert.match(fake.posts[0] ?? "", /^## Tiger Team bot 1\.0\.0\n/u);
  assert.match(fake.posts[1] ?? "", /^## Tiger Team bot 1\.1\.0\n/u);
  assert.deepEqual(posted(), ["bot_changelog:1.0.0", "bot_changelog:1.1.0"]);
  assert.deepEqual(fake.pins, fake.messages.map(message => message.id));
});

test("a failed pin is retried by a later run without a second post", async () => {
  const { env } = setup();
  const fake = fakeDiscord();
  let pinFailed = false;
  let reads = 0;

  const transport: typeof fetch = async (input, init) => {
    if ((init?.method ?? "GET") === "GET") reads += 1;

    if (init?.method === "PUT" && !pinFailed) {
      pinFailed = true;

      return Response.json({ message: "failed" }, { status: 503 });
    }

    return fake.transport(input, init);
  };

  await assert.rejects(runChangelog(env, T(0), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), TWO.slice(1)));
  await runChangelog(env, T(5), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), TWO.slice(1));
  await runChangelog(env, T(10), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), TWO.slice(1));

  assert.equal(fake.posts.length, 1);
  assert.deepEqual(fake.pins, [fake.messages[0]?.id]);
  assert.equal(reads, 1, "the retry pins the saved message and does not search the channel again");
});

for (const [label, status, body] of [
  ["a lost permission", 403, { message: "Missing Permissions", code: 50_013 }],
  ["a deleted post", 404, { message: "Unknown Message", code: 10_008 }],
] as const) {
  test(`a pin refused for ${label} is recorded and not tried again`, async () => {
    const { env } = setup();
    const fake = fakeDiscord();
    let pinCalls = 0;

    const transport: typeof fetch = async (input, init) => {
      if (init?.method === "PUT") {
        pinCalls += 1;

        return Response.json(body, { status });
      }

      return fake.transport(input, init);
    };

    await runChangelog(env, T(0), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), TWO.slice(1));
    await runChangelog(env, T(5), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), TWO.slice(1));

    assert.equal(fake.posts.length, 1);
    assert.equal(pinCalls, 1);
  });
}

test("a new release after a deploy posts as its own message", async () => {
  const { env } = setup();
  const fake = fakeDiscord();

  await runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO.slice(1));
  await runChangelog(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO);

  assert.equal(fake.posts.length, 2);
  assert.match(fake.posts[1] ?? "", /1\.1\.0/u);
});

test("a post that Discord accepted but the bot did not record is not posted again", async () => {
  const { env, posted } = setup();
  const fake = fakeDiscord();

  await runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO.slice(1));
  const { env: fresh, posted: freshPosted } = setup();
  await runChangelog(fresh, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO.slice(1));

  assert.equal(fake.posts.length, 1);
  assert.deepEqual(posted(), ["bot_changelog:1.0.0"]);
  assert.deepEqual(freshPosted(), ["bot_changelog:1.0.0"]);
});

test("a failed post is retried by a later run", async () => {
  const { env, posted } = setup();
  const fake = fakeDiscord();

  fake.failNext(403);
  await assert.rejects(runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO.slice(1)));
  assert.deepEqual(posted(), []);

  await runChangelog(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO.slice(1));
  assert.equal(fake.posts.length, 1);
});

test("a second run inside the lease does nothing", async () => {
  const { env } = setup();
  const fake = fakeDiscord();

  fake.failNext(403);
  await assert.rejects(runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO.slice(1)));
  await runChangelog(env, T(2), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO.slice(1));

  assert.deepEqual(fake.posts, []);
});

const major = (release: Release) => Number(release.version.split(".")[0]);

const namesPlace = (release: Release) => release.product !== "addon";

test("from 2.0.0 on, each note starts with a bold lead-in and every command and file type is in backticks", () => {
  for (const release of RELEASES.filter(item => namesPlace(item) ? major(item) >= 2 : true)) {
    for (const line of allLines(release)) {
      if (namesPlace(release)) assert.match(line, /^\*\*[^*]+\*\*/u, `${release.version}: start with a bold lead-in: ${line}`);
      const outside = line.replace(/`[^`]*`/gu, "");

      assert.doesNotMatch(outside, /(?:^|[\s(])\/[a-z]/u, `${release.version}: put commands in backticks: ${line}`);
      assert.doesNotMatch(outside, /(?:^|\s)\.(?:txt|csv|xlsx|md|json|log)\b/u, `${release.version}: put file types in backticks: ${line}`);
      assert.equal((line.match(/\*\*/gu) ?? []).length % 2, 0, `${release.version}: close every bold: ${line}`);
    }
  }
});

const PLACES = ["Discord bot", "Website", "Events app", "Addon"];

test("from 2.5.0 on, each lead-in names where the change is: the Discord bot, the website, the events app or the addon", () => {
  const selected = RELEASES.filter(item => namesPlace(item) && (major(item) > 2 || (major(item) === 2 && Number(item.version.split(".")[1]) >= 5)));

  assert.ok(selected.length > 0);

  for (const release of selected) {
    const lines = allLines(release);

    assert.ok(lines.length > 0, `${release.version}: has release lines`);

    for (const line of lines) {
      assert.ok(PLACES.some(place => line.startsWith(`**${place}`)), `${release.version}: name the place first (${PLACES.join(", ")}): ${line}`);
    }
  }
});

test("a raised revision edits the posted message once, with its marker, and posts nothing new", async () => {
  const { env } = setup();
  const fake = fakeDiscord();

  await runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO);
  const [first, second] = fake.messages.map(message => message.id);
  const newer: Release = { version: "1.1.0", date: "2026-11-02", revision: 2, improved: ["**Raid reminders** are shorter."] };
  const revised: readonly Release[] = [newer, ...TWO.slice(1)];

  await runChangelog(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), revised);
  await runChangelog(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), revised);

  assert.equal(fake.posts.length, 2, "no new post");
  assert.equal(fake.edits.length, 1, "one edit");
  assert.deepEqual(fake.messages.map(message => message.id), [first, second]);
  const edited = fake.messages[1]?.content ?? "";

  assert.match(edited, /\*\*Raid reminders\*\* are shorter\./u);
  assert.equal(edited, withHiddenMarker(releaseMessage(newer), "tiger-team:job:changelog:1.1.0").content);
});

test("an edit of a deleted (404) or refused (403) post is skipped once, so later runs do not fail", async () => {
  for (const status of [404, 403]) {
    const { env } = setup();
    const fake = fakeDiscord();

    await runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO);
    const revised: readonly Release[] = [{ version: "1.1.0", date: "2026-11-02", revision: 2, improved: ["**Raid reminders** are shorter."] }, ...TWO.slice(1)];

    if (status === 404) fake.messages.splice(1, 1);
    else fake.failNext(403);

    await runChangelog(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), revised);
    await runChangelog(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), revised);

    assert.equal(fake.edits.length, 0, String(status));
    assert.equal(fake.posts.length, 2, String(status));
  }
});

test("a new release with a revision posts its newest text and is not edited after", async () => {
  const { env } = setup();
  const fake = fakeDiscord();
  const releases: readonly Release[] = [{ version: "1.0.0", date: "2026-10-26", revision: 3, added: ["**Hi:** you can talk to the bot."] }];

  await runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), releases);
  await runChangelog(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), releases);

  assert.equal(fake.posts.length, 1);
  assert.equal(fake.edits.length, 0);
});

test("bot-only, addon-only and mixed releases post once each, oldest first, under their own IDs", async () => {
  const { env, posted } = setup();
  const fake = fakeDiscord();
  const releases: readonly Release[] = [BOTH, ADDON_ONLY, BOT_ONLY];

  await runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), releases);
  await runChangelog(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), releases);

  assert.deepEqual(fake.posts.map(post => post.split("\n")[0]), ["## Tiger Team bot 2.40.0", "## Tiger Team addon 0.15.0", "## Tiger Team bot 2.40.1 and addon 0.15.1"]);
  assert.equal(fake.pins.length, 3);
  assert.deepEqual(posted(), ["bot_changelog:2.40.0", "bot_changelog:2.40.1", "bot_changelog:addon-0.15.0"]);
});

test("an addon release leaves earlier bot posts alone and a revision edits only its own post", async () => {
  const { env, posted } = setup();
  const fake = fakeDiscord();

  await runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), TWO);
  const [first, second] = fake.messages.map(message => message.id);
  const addon: Release = { product: "addon", version: "0.15.0", date: "2026-11-03", added: ["One."] };

  await runChangelog(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), [addon, ...TWO]);
  assert.equal(fake.posts.length, 3);
  assert.deepEqual(fake.messages.slice(0, 2).map(message => message.id), [first, second]);
  assert.equal(fake.edits.length, 0);

  const revised: Release = { ...addon, revision: 2, added: ["One, in better words."] };

  await runChangelog(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), [revised, ...TWO]);
  await runChangelog(env, T(15), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), [revised, ...TWO]);

  assert.equal(fake.edits.length, 1);
  assert.equal(fake.messages[2]?.content, withHiddenMarker(releaseMessage(revised), "tiger-team:job:changelog:addon-0.15.0").content);
  assert.deepEqual(posted(), ["bot_changelog:1.0.0", "bot_changelog:1.1.0", "bot_changelog:addon-0.15.0"]);
});

test("a bot release already posted under its version number is not posted again as a product release", async () => {
  const { env } = setup();
  const fake = fakeDiscord();
  const legacy: Release = { version: "2.34.45", date: "2026-12-13", improved: ["**Addon 0.14.12:** Lighter."] };

  await runChangelog(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), [legacy]);
  await runChangelog(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), [{ product: "addon", version: "0.14.13", date: "2026-12-13", added: ["New."] }, legacy]);

  assert.deepEqual(fake.posts.map(post => post.split("\n")[0]), ["## Tiger Team bot 2.34.45", "## Tiger Team addon 0.14.13"]);
});
