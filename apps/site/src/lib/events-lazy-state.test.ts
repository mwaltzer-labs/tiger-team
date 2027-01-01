import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { guildEventSchema } from "./events.ts";
import type { EventTransport } from "./event-transport.ts";
import { startEvents, type EventLoaders } from "../scripts/events-app.ts";
import type { Request } from "../scripts/event-operations.ts";
import { boardAction, click, eventAction, initialModel, type EventAction, type Model } from "../scripts/events-model.ts";
import type { mountEvents } from "../scripts/events-ui.ts";
import { raidRosters } from "../scripts/raid-rosters.ts";
import type { Raid, Roster } from "../scripts/roster-model.ts";

const officerSession = {
  memberId: "1",
  displayName: "Officer",
  csrfToken: "csrf-1",
  canManage: true,
  canManageRosters: true,
} as const;

const fixtureRaid: Raid = {
  id: 1,
  eventId: "20",
  title: "Fixture raid 1",
  startsAt: "2030-06-12T18:30:00Z",
  size: 10,
  optional: false,
  crew: "onyx",
  draft: false,
  confirmed: false,
};

const fixtureRaid2: Raid = {
  id: 2,
  eventId: "21",
  title: "Fixture raid 2",
  startsAt: "2030-06-13T18:30:00Z",
  size: 10,
  optional: false,
  crew: "onyx",
  draft: false,
  confirmed: false,
};

const fixtureRoster: Roster = {
  revision: "rev-1",
  needsProposal: true,
  source: "signups",
  players: [
    { id: 1, name: "Fixture 1", class: "Warrior", spec: null, role: "tank", crew: "onyx", rank: "Member", state: "in", blocked: null },
    { id: 2, name: "Fixture 2", class: "Priest", spec: null, role: "healer", crew: "onyx", rank: "Member", state: "in", blocked: null },
  ],
  seats: [
    { id: 1, group: 1, role: "tank" },
    { id: 2, group: 1, role: "healer" },
  ],
};

const event20 = Schema.decodeUnknownSync(guildEventSchema)({
  id: "20",
  creatorId: "1",
  title: "Practice 20",
  description: "First event",
  kind: "dungeon",
  unofficial: false,
  startsAt: "2030-06-11T18:30:00Z",
  endsAt: "2030-06-11T19:51:00Z",
  timeZone: "UTC",
  channelId: "3",
  version: 1,
  status: "published",
  capacity: 5,
  options: [{ id: "tank", label: "Tank", capacity: 1 }],
  repeat: null,
  reminderMinutes: [15],
});

const event21 = Schema.decodeUnknownSync(guildEventSchema)({
  ...event20,
  id: "21",
  title: "Practice 21",
  description: "Second event",
});

const decodeAskBody = Schema.decodeUnknownSync(Schema.Struct({ message: Schema.String }));

interface FakeViewport {
  compact: boolean;
  narrow: boolean;
}

function installFakeBrowser(t: test.TestContext, href = "https://tiger.test/events", viewport: FakeViewport = { compact: false, narrow: false }) {
  const keys = ["window", "document", "location", "history", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame"] as const;
  const windowListeners = new Map<string, Set<(event: { readonly persisted?: boolean }) => void>>();

  t.after(() => {
    for (const handler of windowListeners.get("pagehide") ?? []) handler({ persisted: false });

    for (const key of keys) Reflect.deleteProperty(globalThis, key);
  });

  const matchMedia = (query: string) => ({
    get matches() {
      if (query.includes("48.999rem")) return viewport.compact;

      if (query.includes("68rem")) return viewport.narrow;

      return false;
    },
    addEventListener() {},
  });

  Object.defineProperty(globalThis, "window", {
    value: {
      addEventListener(type: string, handler: (event: { readonly persisted?: boolean }) => void) {
        const listeners = windowListeners.get(type) ?? new Set();
        listeners.add(handler);
        windowListeners.set(type, listeners);
      },
      removeEventListener(type: string, handler: (event: { readonly persisted?: boolean }) => void) {
        windowListeners.get(type)?.delete(handler);
      },
      matchMedia,
      setTimeout,
      clearTimeout,
      innerHeight: 900,
    },
    configurable: true,
  });

  Object.defineProperty(globalThis, "document", {
    value: {
      hidden: false,
      activeElement: null,
      addEventListener() {},
    },
    configurable: true,
  });

  Object.defineProperty(globalThis, "location", {
    value: { href, hash: "", assign() {} },
    configurable: true,
  });

  Object.defineProperty(globalThis, "history", {
    value: { replaceState() {} },
    configurable: true,
  });

  Object.defineProperty(globalThis, "MutationObserver", {
    value: class {
      observe() {}
      disconnect() {}
    },
    configurable: true,
  });

  Object.defineProperty(globalThis, "requestAnimationFrame", { value: () => 0, configurable: true });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { value() {}, configurable: true });

  return viewport;
}

function createFakeViews(initial: Model): ReturnType<typeof mountEvents> {
  let current = initial;

  return {
    get: () => current,
    patch: (changes: Partial<Model>) => { current = { ...current, ...changes }; },
    focus() {},
    scroll() {},
    send() {},
    dispose() {},
  };
}

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 20));
}

function createRosterRequest(askedMessages: string[]): Request {
  return async (operation, options) => {
    if (operation.path === "rosters") return Option.getOrThrow(operation.decode({ raids: [fixtureRaid] }));

    if (operation.path === "rosters/1") return Option.getOrThrow(operation.decode(fixtureRoster));

    if (operation.path === "rosters/1/assistant") {
      const payload = decodeAskBody(JSON.parse(options?.body ?? "{}"));
      askedMessages.push(payload.message);

      return Option.getOrThrow(operation.decode({ reply: "Checked." }));
    }

    throw new Error(`Unexpected roster request: ${operation.path}`);
  };
}

function startEventsHarness(t: test.TestContext, loaders: EventLoaders = {}) {
  installFakeBrowser(t);
  let model: Model | undefined;
  let emit: ((message: EventAction) => void) | undefined;
  const focused: string[] = [];

  const fakeMount: typeof mountEvents = (_container, initial, onEmit) => {
    model = initial;
    emit = onEmit;

    return {
      get: () => model ?? initial,
      patch: (changes: Partial<Model>) => { model = { ...(model ?? initial), ...changes }; },
      focus(name: string) { focused.push(name); },
      scroll() {},
      send() {},
      dispose() {},
    };
  };

  const rootEl = { remove() {} };

  const appEl = {
    dataset: { layout: "focused" },
    querySelector(selector: string) {
      return selector === "[data-events-root]" ? rootEl : null;
    },
  };

  const transport: EventTransport = {
    surface: "website",
    async connect() {
      return null;
    },
    async request(path) {
      if (path === "bootstrap") {
        return Response.json({
          session: officerSession,
          google: { configured: false, connected: false, autoSyncCalendarId: null },
          events: [event20, event21],
          nextCursor: null,
        });
      }

      if (path === "events/20") return Response.json(event20);

      if (path === "events/21") return Response.json(event21);

      if (path === "rosters") return Response.json({ raids: [fixtureRaid, fixtureRaid2] });

      if (path === "rosters/1" || path === "rosters/2") return Response.json(fixtureRoster);

      throw new Error(`Unexpected path: ${path}`);
    },
    async logout() {},
    clear() {},
    onDisconnect() {},
    async openWebsite() {},
  };

  startEvents(Object.assign(appEl), transport, fakeMount, loaders);

  return {
    getModel: () => {
      assert.ok(model !== undefined);

      return model;
    },
    emit: (message: EventAction) => {
      assert.ok(emit !== undefined);
      emit(message);
    },
    focused,
  };
}

test("delayed lazy assistant submit sends the captured first message, ignores rapid double-submit, and keeps a newly typed draft", async t => {
  installFakeBrowser(t);
  const assistantDeferred = Promise.withResolvers<typeof import("../scripts/roster-assistant.ts")>();
  const askedMessages: string[] = [];
  const base = initialModel(false, "2030-06");

  const views = createFakeViews({
    ...base,
    session: officerSession,
    board: {
      ...base.board,
      open: true,
      raids: [fixtureRaid],
      raid: fixtureRaid,
      roster: fixtureRoster,
      seats: fixtureRoster.seats,
    },
  });

  const controller = raidRosters(views, createRosterRequest(askedMessages), () => {}, undefined, {
    assistant: () => assistantDeferred.promise,
  });

  controller.handle(eventAction.Conversation({ input: "First message" }));
  controller.handle(boardAction("send"));
  controller.handle(eventAction.Conversation({ input: "New draft" }));
  controller.handle(boardAction("send"));

  assistantDeferred.resolve(await import("../scripts/roster-assistant.ts"));
  await flush();

  assert.deepEqual(askedMessages, ["First message"]);
  assert.equal(views.get().board.chat.input, "New draft");
  assert.deepEqual(views.get().board.chat.entries.map(entry => entry.question), ["First message"]);
});

test("closing the board while lazy assistant module loads cancels the pending submit", async t => {
  installFakeBrowser(t);
  const base = initialModel(false, "2030-06");
  const assistantDeferred = Promise.withResolvers<typeof import("../scripts/roster-assistant.ts")>();
  const askedMessages: string[] = [];

  const views = createFakeViews({
    ...base,
    session: officerSession,
    board: {
      ...base.board,
      open: true,
      raids: [fixtureRaid],
      raid: fixtureRaid,
      roster: fixtureRoster,
      seats: fixtureRoster.seats,
    },
  });

  const controller = raidRosters(views, createRosterRequest(askedMessages), () => {}, undefined, {
    assistant: () => assistantDeferred.promise,
  });

  controller.handle(eventAction.Conversation({ input: "First message" }));
  controller.handle(boardAction("send"));
  controller.handle(boardAction("back"));

  assistantDeferred.resolve(await import("../scripts/roster-assistant.ts"));
  await flush();

  assert.deepEqual(askedMessages, []);
  assert.equal(views.get().board.open, false);
});

test("stopping while lazy assistant module loads cancels the pending submit and restores the draft", async t => {
  installFakeBrowser(t);
  const base = initialModel(false, "2030-06");
  const assistantDeferred = Promise.withResolvers<typeof import("../scripts/roster-assistant.ts")>();
  const askedMessages: string[] = [];

  const views = createFakeViews({
    ...base,
    session: officerSession,
    board: {
      ...base.board,
      open: true,
      raids: [fixtureRaid],
      raid: fixtureRaid,
      roster: fixtureRoster,
      seats: fixtureRoster.seats,
    },
  });

  const controller = raidRosters(views, createRosterRequest(askedMessages), () => {}, undefined, {
    assistant: () => assistantDeferred.promise,
  });

  controller.handle(eventAction.Conversation({ input: "First message" }));
  controller.handle(boardAction("send"));
  controller.handle(boardAction("stop"));

  assistantDeferred.resolve(await import("../scripts/roster-assistant.ts"));
  await flush();

  assert.deepEqual(askedMessages, []);
  assert.equal(views.get().board.chat.busy, false);
  assert.equal(views.get().board.chat.input, "First message");
});

test("stale lazy editor does not open after closing the event", async t => {
  const editorDeferred = Promise.withResolvers<typeof import("../scripts/events-editor.ts")>();
  const harness = startEventsHarness(t, { editor: () => editorDeferred.promise });
  await flush();

  harness.emit(eventAction.Open({ id: "20", area: "agenda" }));
  harness.emit(click("edit"));
  harness.emit(click("close-detail"));

  editorDeferred.resolve(await import("../scripts/events-editor.ts"));
  await flush();

  assert.equal(harness.getModel().editor, null);
  assert.equal(harness.getModel().editing, null);
  assert.equal(harness.getModel().selected, null);
});

test("stale lazy editor does not open after switching selection to another event", async t => {
  const editorDeferred = Promise.withResolvers<typeof import("../scripts/events-editor.ts")>();
  const harness = startEventsHarness(t, { editor: () => editorDeferred.promise });
  await flush();

  harness.emit(eventAction.Open({ id: "20", area: "agenda" }));
  harness.emit(click("edit"));
  harness.emit(eventAction.Open({ id: "21", area: "agenda" }));

  editorDeferred.resolve(await import("../scripts/events-editor.ts"));
  await flush();

  assert.equal(harness.getModel().editor, null);
  assert.equal(harness.getModel().editing, null);
  assert.equal(harness.getModel().selected?.id, "21");
});

test("stale lazy roster board does not open after opening an event", async t => {
  const rostersDeferred = Promise.withResolvers<typeof import("../scripts/raid-rosters.ts")>();
  const harness = startEventsHarness(t, { rosters: () => rostersDeferred.promise });
  await flush();

  harness.emit(click("rosters-open"));
  harness.emit(eventAction.Open({ id: "20", area: "agenda" }));

  rostersDeferred.resolve(await import("../scripts/raid-rosters.ts"));
  await flush();

  assert.equal(harness.getModel().board.open, false);
  assert.equal(harness.getModel().selected?.id, "20");
});

test("lazy raid roster controller reads live media queries after a resize before first open", async t => {
  const viewport = installFakeBrowser(t, "https://tiger.test/events", { compact: false, narrow: false });
  const initial = initialModel(false, "2030-06");

  assert.equal(initial.board.compact, false);
  assert.equal(initial.board.picker, true);
  assert.equal(initial.board.narrow, false);

  viewport.compact = true;
  viewport.narrow = true;

  const views = createFakeViews({ ...initial, session: officerSession });
  const controller = raidRosters(views, createRosterRequest([]), () => {});

  await controller.open();

  assert.equal(views.get().board.compact, true);
  assert.equal(views.get().board.picker, false);
  assert.equal(views.get().board.narrow, true);
});

test("stale lazy editor from board does not open after switching raids", async t => {
  const editorDeferred = Promise.withResolvers<typeof import("../scripts/events-editor.ts")>();
  const harness = startEventsHarness(t, { editor: () => editorDeferred.promise });
  await flush();

  harness.emit(click("rosters-open"));
  await flush();
  assert.equal(harness.getModel().board.open, true);
  assert.equal(harness.getModel().board.raid?.id, 1);

  harness.emit(click("roster-create"));
  harness.emit(eventAction.ChooseRaid({ id: 2 }));
  await flush();

  editorDeferred.resolve(await import("../scripts/events-editor.ts"));
  await flush();

  assert.equal(harness.getModel().editor, null);
  assert.equal(harness.getModel().board.raid?.id, 2);
});

test("stale lazy editor from board does not open after opening the assistant", async t => {
  const editorDeferred = Promise.withResolvers<typeof import("../scripts/events-editor.ts")>();
  const harness = startEventsHarness(t, { editor: () => editorDeferred.promise });
  await flush();

  harness.emit(click("rosters-open"));
  await flush();
  assert.equal(harness.getModel().board.open, true);

  harness.emit(click("roster-create"));
  harness.emit(boardAction("open-assistant"));
  await flush();

  editorDeferred.resolve(await import("../scripts/events-editor.ts"));
  await flush();

  assert.equal(harness.getModel().editor, null);
  assert.equal(harness.getModel().board.chat.open, true);
});

test("closing a dirty event form asks to discard changes while a clean form closes immediately", async t => {
  const editorMod = await import("../scripts/events-editor.ts");
  const harness = startEventsHarness(t, { editor: async () => editorMod });
  await flush();

  harness.emit(click("create"));
  await flush();
  assert.notEqual(harness.getModel().editor, null);

  harness.emit(click("close-editor"));
  assert.equal(harness.getModel().editor, null, "clean form closes immediately");

  harness.emit(click("create"));
  await flush();
  harness.emit(eventAction.Field({ name: "title", value: "Hyjal Summit, first four" }));
  harness.emit(click("close-editor"));

  assert.equal(
    harness.getModel().editor?.title,
    "Hyjal Summit, first four",
    "dirty form stays open and keeps typed entries instead of silently deleting them",
  );
  assert.equal(harness.getModel().editorDiscard, true, "dirty form asks Discard changes?");
  assert.equal(harness.focused.at(-1), "discard-no", "focus moves to Keep editing");

  harness.emit(click("discard-no"));
  assert.equal(harness.getModel().editorDiscard, false);
  assert.equal(harness.getModel().editor?.title, "Hyjal Summit, first four");

  harness.emit(click("close-editor"));
  assert.equal(harness.getModel().editorDiscard, true);
  harness.emit(click("discard-yes"));
  assert.equal(harness.getModel().editor, null, "confirming discard closes the form");
});

test("invalid raid place totals mark offending fields invalid and focus the first invalid field on save", async t => {
  const editorMod = await import("../scripts/events-editor.ts");
  const harness = startEventsHarness(t, { editor: async () => editorMod });
  await flush();

  harness.emit(click("create"));
  await flush();
  harness.emit(eventAction.Field({ name: "kind", value: "raid" }));
  harness.emit(eventAction.Field({ name: "title", value: "Hyjal Summit" }));
  harness.emit(eventAction.Field({ name: "raidHealer", value: "9" }));
  harness.emit(click("save"));

  const model = harness.getModel();
  assert.notEqual(model.editor, null, "invalid form stays open");
  assert.deepEqual(model.editorInvalid, ["raidHealer"]);
  assert.equal(model.editorNotice.failed, false, "inline raid place total error is not duplicated in the footer notice");
  assert.equal(model.editorNotice.message, "", "inline raid place total error is not duplicated in the footer notice");
  assert.equal(harness.focused.at(-1), "raidHealer", "focus moves to the first invalid field");
});

test("opening the roster board uses the combined initial roster without a second HTTP request and still fetches on raid switch", async t => {
  installFakeBrowser(t);
  const paths: string[] = [];

  const fixtureRoster2: Roster = {
    ...fixtureRoster,
    revision: "rev-2",
    source: "draft",
  };

  const base = initialModel(false, "2030-06");
  const views = createFakeViews({ ...base, session: officerSession });

  const combinedRequest: Request = async operation => {
    paths.push(operation.path);

    if (operation.path === "rosters") {
      return Option.getOrThrow(operation.decode({
        raids: [fixtureRaid, fixtureRaid2],
        initial: { raidId: fixtureRaid.id, roster: fixtureRoster },
      }));
    }

    if (operation.path === "rosters?eventId=21") {
      return Option.getOrThrow(operation.decode({
        raids: [fixtureRaid, fixtureRaid2],
        initial: { raidId: fixtureRaid2.id, roster: fixtureRoster2 },
      }));
    }

    if (operation.path === "rosters/2") {
      return Option.getOrThrow(operation.decode(fixtureRoster2));
    }

    throw new Error(`Unexpected roster request: ${operation.path}`);
  };

  const controller = raidRosters(views, combinedRequest, () => {});
  await controller.open();

  assert.deepEqual(paths, ["rosters"]);
  assert.equal(views.get().board.raid?.id, fixtureRaid.id);
  assert.deepEqual(views.get().board.roster, fixtureRoster);
  assert.deepEqual(views.get().board.seats, fixtureRoster.seats);

  controller.handle(eventAction.ChooseRaid({ id: fixtureRaid2.id }));
  await flush();
  assert.deepEqual(paths, ["rosters", "rosters/2"]);
  assert.equal(views.get().board.raid?.id, fixtureRaid2.id);
  assert.deepEqual(views.get().board.roster, fixtureRoster2);

  controller.back();
  paths.length = 0;
  await controller.open("21");
  assert.deepEqual(paths, ["rosters?eventId=21"]);
  assert.equal(views.get().board.raid?.id, fixtureRaid2.id);
  assert.deepEqual(views.get().board.roster, fixtureRoster2);
});

test("roster board keeps raid choices usable when initial detail is null and the first raid lineup fails", async t => {
  installFakeBrowser(t);
  const paths: string[] = [];
  const base = initialModel(false, "2030-06");
  const views = createFakeViews({ ...base, session: officerSession });

  const fixtureRoster2: Roster = {
    ...fixtureRoster,
    revision: "rev-2",
    source: "confirmed",
  };

  const degradedRequest: Request = async operation => {
    paths.push(operation.path);

    if (operation.path === "rosters") {
      return Option.getOrThrow(operation.decode({
        raids: [fixtureRaid, fixtureRaid2],
        initial: null,
      }));
    }

    if (operation.path === "rosters/1") {
      throw new Error("Could not load roster.");
    }

    if (operation.path === "rosters/2") {
      return Option.getOrThrow(operation.decode(fixtureRoster2));
    }

    throw new Error(`Unexpected roster request: ${operation.path}`);
  };

  const controller = raidRosters(views, degradedRequest, () => {});
  await controller.open();

  assert.deepEqual(paths, ["rosters", "rosters/1"]);
  assert.deepEqual(views.get().board.raids.map(item => item.id), [fixtureRaid.id, fixtureRaid2.id]);
  assert.equal(views.get().board.roster, null);
  assert.equal(views.get().board.message, "Could not load roster.");

  controller.handle(eventAction.ChooseRaid({ id: fixtureRaid2.id }));
  await flush();

  assert.deepEqual(paths, ["rosters", "rosters/1", "rosters/2"]);
  assert.equal(views.get().board.raid?.id, fixtureRaid2.id);
  assert.deepEqual(views.get().board.roster, fixtureRoster2);
  assert.equal(views.get().board.message, "");
});
