import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { armoryUrl } from "./live-roster.ts";
import { publicRosterSchema } from "@tiger/core/public-roster";

const decodePublicRoster = Schema.decodeUnknownSync(publicRosterSchema);

test("the Armory link uses both names, lower case, joined with a dash", () => {
  assert.equal(armoryUrl("Alder", "McStone"), "https://worldofwarcraft.blizzard.com/en-us/forever/us/armory/character/alder-mcstone");
});

test("the roster schema accepts a character with talents and one without", () => {
  const parsed = decodePublicRoster({ characters: [
    { first_name: "A", last_name: "B", class: "paladin", spec: "holy", role: "healer", rank: "raider", talents: [{ spec: "holy", points: [31, 0, 20], active: true }, { spec: null, points: [0, 0, 0], active: false }] },
    { first_name: "C", last_name: "D", class: "mage", spec: "frost", role: "ranged", rank: "raider" },
  ] });

  assert.equal(parsed.characters[0]?.talents?.length, 2);
  assert.equal(parsed.characters[1]?.talents, undefined);
  assert.throws(() => decodePublicRoster({ characters: [{ first_name: "A", last_name: "B", class: "mage", spec: "frost", role: "ranged", rank: "raider", talents: [{ spec: "frost", points: [-1], active: true }] }] }));
});

test("live refresh replaces or clears the update time and preserves the page on failure", async t => {
  const children: Array<{ dateTime: string; textContent: string }> = [];

  const line = {
    dataset: { template: "Updated {when}" },
    children,
    replaceChildren(...children: Array<{ dateTime: string; textContent: string }>) { this.children = children; },
  };

  const document = {
    querySelector(selector: string) {
      if (selector === "[data-crew-seam], [data-updated]") return line;

      return null;
    },
    querySelectorAll(selector: string) { return selector === "[data-updated]" ? [line] : []; },
    createElement() { return { dateTime: "", textContent: "" }; },
    addEventListener() {},
  };

  Object.defineProperty(globalThis, "document", { value: document, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, "document"); });

  let sequence = 0;

  async function refresh(response: Response | Error) {
    t.mock.method(globalThis, "fetch", async () => {
      if (response instanceof Error) throw response;

      return response;
    });
    sequence += 1;
    await import(`../scripts/live-roster.ts?test=${sequence}`);
    await new Promise(resolve => setImmediate(resolve));
  }

  const valid = "2026-10-05T20:12:00.000Z";

  for (const updated_at of [null, undefined, "invalid"]) {
    await refresh(Response.json({ characters: [], updated_at: valid }));
    assert.equal(line.children[0]?.dateTime, valid);
    assert.equal(line.children[0]?.textContent, "Updated Oct 5, 2026, 3:12 PM Central");
    await refresh(Response.json({ characters: [], updated_at }));
    assert.equal(line.children.length, 0, `clears ${String(updated_at)} time`);
  }

  await refresh(Response.json({ characters: [], updated_at: valid }));

  for (const response of [new Response(null, { status: 500 }), Response.json({ characters: "invalid" }), new Error("offline")]) {
    await refresh(response);
    assert.equal(line.children[0]?.dateTime, valid);
  }
});

test("live refresh defers roster DOM and timestamp together while focus is inside the roster and applies both on focusout", async t => {
  interface MockNode {
    readonly nodeType: number;
  }

  interface MockFocusEvent {
    readonly relatedTarget: MockNode | null;
  }

  interface MockElement {
    readonly dataset: Record<string, string>;
    readonly children: MockElement[];
    setAttribute(): void;
    append(...nodes: MockElement[]): void;
  }

  const listeners = new Map<string, Array<(event: MockFocusEvent) => void>>();
  const initialTime = "2026-10-05T20:12:00.000Z";
  const nextTime = "2026-10-05T20:30:00.000Z";

  const lineChildren: Array<{ dateTime: string; textContent: string }> = [{ dateTime: initialTime, textContent: "Updated Oct 5, 2026, 3:12 PM Central" }];

  const line = {
    dataset: { template: "Updated {when}" },
    children: lineChildren,
    replaceChildren(...children: Array<{ dateTime: string; textContent: string }>) { this.children = children; },
  };

  const focusedLink: MockNode = { nodeType: 1 };
  const siblingLink: MockNode = { nodeType: 1 };
  const outsideButton: MockNode = { nodeType: 1 };

  const countParagraph = { textContent: "1 member" };
  const tankItems: MockElement[] = [];

  const tankList = {
    children: tankItems,
    replaceChildren(...items: MockElement[]) { this.children = items; },
  };

  const tankSide = {
    setAttribute() {},
    querySelector(selector: string) {
      if (selector === "ul") return tankList;

      return null;
    },
  };

  const rowEl = {
    querySelector(selector: string) {
      if (selector === '.crew-side[data-crew="onyx"]') return tankSide;

      return null;
    },
  };

  const root = {
    dataset: { names: "true", placed: "true", copy: JSON.stringify({ "team.crews.count": "{count} member | {count} members" }) },
    contains(target: MockNode | null) { return target === focusedLink || target === siblingLink; },
    querySelector(selector: string) {
      if (selector === ".crew-intro p") return countParagraph;

      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === ".crew-row") return [rowEl];

      return [];
    },
  };

  function makeElement(): MockElement {
    const children: MockElement[] = [];

    return {
      dataset: {},
      children,
      setAttribute() {},
      append(...nodes: MockElement[]) { children.push(...nodes); },
    };
  }

  const documentMock = {
    activeElement: focusedLink,
    querySelector(selector: string) {
      if (selector === "[data-crew-seam], [data-updated]" || selector === "[data-crew-seam]") return root;

      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === "[data-crew-seam]") return [root];

      if (selector === "[data-updated]") return [line];

      return [];
    },
    createElement() { return makeElement(); },
    createElementNS() { return makeElement(); },
    addEventListener(type: string, handler: (event: MockFocusEvent) => void) {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
  };

  Object.defineProperty(globalThis, "document", { value: documentMock, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, "document"); });

  t.mock.method(globalThis, "fetch", async () => Response.json({
    updated_at: nextTime,
    characters: [
      { first_name: "Alder", last_name: "Stone", class: "warrior", spec: "protection", role: "tank", rank: "raider", crew: "onyx" },
      { first_name: "Birch", last_name: "Leaf", class: "priest", spec: "holy", role: "healer", rank: "raider", crew: "onyx" },
    ],
  }));

  const focusTag = "focus-defer";
  await import(`../scripts/live-roster.ts?test=${focusTag}`);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(countParagraph.textContent, "1 member", "roster DOM stays unchanged while focused");
  assert.equal(line.children[0]?.dateTime, initialTime, "timestamp stays aligned with the deferred roster");

  documentMock.activeElement = siblingLink;

  for (const handler of listeners.get("focusout") ?? []) handler({ relatedTarget: siblingLink });
  assert.equal(countParagraph.textContent, "1 member", "moving focus to another link inside the roster keeps update deferred");
  assert.equal(line.children[0]?.dateTime, initialTime);

  documentMock.activeElement = outsideButton;

  for (const handler of listeners.get("focusout") ?? []) handler({ relatedTarget: outsideButton });
  assert.equal(countParagraph.textContent, "2 members", "roster DOM updates once focus leaves");
  assert.equal(line.children[0]?.dateTime, nextTime, "timestamp updates together with the roster DOM");
});
