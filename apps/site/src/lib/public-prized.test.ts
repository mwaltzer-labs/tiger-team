import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { publicFeeds } from "@tiger/core/public-feeds";
import { loadPublicFeed } from "../client/public-feed.ts";
import { decodePublicPrized, publicPrizedFeed } from "../client/public-prized-feed.ts";
import { decodePublicRoster } from "../client/public-roster-feed.ts";
import { readCopy } from "../scripts/page-copy.ts";

const decodePublicPrizedSync = Schema.decodeUnknownSync(publicFeeds.prized.schema);

const decodePublicPrizedOption = Schema.decodeUnknownOption(publicFeeds.prized.schema);

test("the public prized feed takes an item with no season, a null season and a season name", () => {
  const parsed = decodePublicPrizedSync({
    revision: 4,
    prized: [{ item_id: 1, name: "One" }, { item_id: 2, name: "Two", season: null }, { item_id: 3, name: "Three", season: "Season 2" }],
  });

  assert.deepEqual(parsed.prized.map(item => item.season), [undefined, null, "Season 2"]);
});

test("must fail: a season that is not text is refused", () => {
  assert.equal(Option.isSome(decodePublicPrizedOption({ revision: 0, prized: [{ item_id: 1, name: "One", season: 2 }] })), false);
});

test("the public list omits old assignment records during the change to Legendary chains", () => {
  const list = decodePublicPrizedSync({ revision: 3, prized: [], assignments: [{ recipient: "Synthetic" }] });

  assert.deepEqual(list, { revision: 3, prized: [] });
});

test("loadPublicFeed returns null on network and invalid JSON failures without throwing", async t => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("offline");
  });
  assert.equal(await loadPublicFeed(publicPrizedFeed), null);

  t.mock.method(globalThis, "fetch", async () => new Response("not-json", { status: 200 }));
  assert.equal(await loadPublicFeed(publicPrizedFeed), null);
});

test("pure public feed and page-copy decoders match @tiger/core Effect schemas across valid and invalid inputs", () => {
  const decodeRosterSchema = Schema.decodeUnknownOption(publicFeeds.roster.schema);

  const prizedCases: readonly unknown[] = [
    { revision: 0, prized: [] },
    { revision: 4, prized: [{ item_id: 1, name: "One" }, { item_id: 2, name: "Two", season: null }, { item_id: null, name: "Three", season: "Season 2" }], assignments: [{ extra: true }] },
    { revision: -1, prized: [] },
    { revision: 1.5, prized: [] },
    { revision: 0, prized: [{ item_id: 1.5, name: "Bad" }] },
    { revision: 0, prized: [{ item_id: 1, name: "One", season: 2 }] },
    null,
    [],
  ];

  for (const sample of prizedCases) {
    assert.deepEqual(decodePublicPrized(sample), Option.getOrNull(decodePublicPrizedOption(sample)), JSON.stringify(sample));
  }

  const rosterCases: readonly unknown[] = [
    { characters: [] },
    {
      characters: [
        {
          first_name: "Rook",
          last_name: "Dale",
          class: "warrior",
          spec: "protection",
          role: "tank",
          rank: "raider",
          crew: "onyx",
          duties: ["tank-lead"],
          talents: [{ spec: "protection", points: [11, 5, 35], active: true }],
          extra: "stripped",
        },
        {
          display_name: null,
          crew: null,
          first_name: "Moss",
          last_name: "Vale",
          class: "priest",
          spec: "holy",
          role: "healer",
          rank: "trial",
          founding: true,
        },
      ],
      crews: [
        { slug: "onyx", name: "Onyx", seats: [{ role: "tank", raid_seats: 2, filled: 1, open_raid_seats: 1 }] },
      ],
      classes_by_role: { tank: ["warrior"], healer: ["priest"], melee: ["rogue"], ranged: ["mage"] },
      preferred_by_role: { tank: "warrior" },
      updated_at: "2026-12-17T02:00:00Z",
      ignored: 123,
    },
    { characters: [{ first_name: "A", last_name: "B", class: "warrior", spec: "arms", role: "melee", rank: "" }] },
    { characters: [{ first_name: "A", last_name: "B", class: "warrior", spec: "arms", role: "melee", rank: "raider", crew: "cobalt" }] },
    { characters: [{ first_name: "A", last_name: "B", class: "warrior", spec: "arms", role: "melee", rank: "raider", founding: "yes" }] },
    { characters: [], classes_by_role: { tank: ["monk"], healer: [], melee: [], ranged: [] } },
    { characters: [], crews: [{ slug: "onyx", name: "Onyx", seats: [{ role: "tank", raid_seats: -1, filled: 0, open_raid_seats: 0 }] }] },
    null,
  ];

  for (const sample of rosterCases) {
    assert.deepEqual(decodePublicRoster(sample), Option.getOrNull(decodeRosterSchema(sample)), JSON.stringify(sample));
  }

  assert.deepEqual(readCopy('{"a":"one","b":"two"}'), { a: "one", b: "two" });
  assert.deepEqual(readCopy('{"a":1}'), {});
  assert.deepEqual(readCopy('["a"]'), {});
  assert.deepEqual(readCopy("not-json"), {});
  assert.deepEqual(readCopy(undefined), {});
});

test("fallback build with failed refresh shows unavailable state while live empty response confirms empty list", async t => {
  const makeState = () => {
    const revEl = { textContent: "Revision v0" };

    const emptyEl = {
      textContent: "No items are on the prized list yet.",
      hidden: false,
      toggleAttribute(name: string, force?: boolean) {
        if (name === "hidden") this.hidden = Boolean(force);
      },
    };

    const listItems: object[] = [];

    const listEl = {
      hidden: true,
      children: listItems,
      replaceChildren(...items: object[]) { this.children = items; },
      toggleAttribute(name: string, force?: boolean) {
        if (name === "hidden") this.hidden = Boolean(force);
      },
    };

    const root = {
      dataset: {
        prizedSource: "fallback",
        versionTemplate: "Revision v{revision}",
        emptyText: "No items are on the prized list yet.",
        unavailableText: "The prized list is temporarily unavailable. Refresh to try again.",
      },
      querySelector(selector: string) {
        if (selector === "[data-prized-rev]") return revEl;

        if (selector === "[data-prized-items]") return listEl;

        if (selector === "[data-prized-items-empty]") return emptyEl;

        return null;
      },
    };

    return { root, revEl, emptyEl, listEl };
  };

  let state = makeState();

  const documentMock = {
    querySelector(selector: string) {
      return selector === "[data-prized-live]" ? state.root : null;
    },
    querySelectorAll() { return []; },
    createElement() { return { className: "", textContent: "", append() {} }; },
  };

  const windowMock = {
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    addEventListener() {},
  };

  Object.defineProperty(globalThis, "document", { value: documentMock, configurable: true });
  Object.defineProperty(globalThis, "window", { value: windowMock, configurable: true });
  Object.defineProperty(globalThis, "matchMedia", { value: windowMock.matchMedia, configurable: true });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "matchMedia");
  });

  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const failTag = "prized-fallback-fail";
  await import(`../scripts/loot-system.ts?test=${failTag}`);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(state.revEl.textContent, "", "fallback failure clears fake revision");
  assert.equal(state.emptyEl.textContent, "The prized list is temporarily unavailable. Refresh to try again.");
  assert.equal(state.emptyEl.hidden, false);
  assert.equal(state.listEl.hidden, true);

  state = makeState();
  t.mock.method(globalThis, "fetch", async () => Response.json({ revision: 0, prized: [] }));
  const liveTag = "prized-live-empty";
  await import(`../scripts/loot-system.ts?test=${liveTag}`);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(state.revEl.textContent, "Revision v0");
  assert.equal(state.emptyEl.textContent, "No items are on the prized list yet.");
  assert.equal(state.emptyEl.hidden, false);
  assert.equal(state.listEl.hidden, true);
});
