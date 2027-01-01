import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { guildEventSchema } from "./events.ts";
import { startEvents } from "../scripts/events-app.ts";
import { googleSectionHidden, type mountEvents } from "../scripts/events-ui.ts";
import { click, eventAction, type EventAction, type Model } from "../scripts/events-model.ts";
import type { EventTransport } from "../lib/event-transport.ts";

function installFakeBrowser(t: test.TestContext, href: string) {
  const keys = ["window", "document", "location", "history", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame"] as const;
  const windowListeners = new Map<string, Set<(event: { readonly persisted?: boolean }) => void>>();

  t.after(() => {
    for (const handler of windowListeners.get("pagehide") ?? []) handler({ persisted: false });

    for (const key of keys) Reflect.deleteProperty(globalThis, key);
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
      matchMedia: () => ({ matches: false, addEventListener() {} }),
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
}

async function startEventsSession(t: test.TestContext, href: string, request: EventTransport["request"]) {
  installFakeBrowser(t, href);
  let model: Model | undefined;
  let emit: ((message: EventAction) => void) | undefined;

  const fakeMount: typeof mountEvents = (_container, initial, onEmit) => {
    model = initial;
    emit = onEmit;

    return {
      get: () => model ?? initial,
      patch: (changes: Partial<Model>) => { model = { ...(model ?? initial), ...changes }; },
      focus() {},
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
    request,
    async logout() {},
    clear() {},
    onDisconnect() {},
    async openWebsite() {},
  };

  startEvents(Object.assign(appEl), transport, fakeMount);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(model !== undefined);
  assert.ok(emit !== undefined);

  return {
    getModel: () => {
      assert.ok(model !== undefined);

      return model;
    },
    emit: (message: EventAction) => {
      assert.ok(emit !== undefined);
      emit(message);
    },
  };
}

async function runEventsBootstrap(t: test.TestContext, href: string, request: EventTransport["request"]) {
  return (await startEventsSession(t, href, request)).getModel();
}

test("google=connected preserves the calendar load error and retry control when loading calendars fails", async t => {
  const model = await runEventsBootstrap(t, "https://tiger.test/events?google=connected", async path => {
    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: { configured: true, connected: true, autoSyncCalendarId: null, disconnectPending: false },
        events: [],
        nextCursor: null,
      });
    }

    if (path === "google/calendars") {
      return Response.json({ message: "Calendar list unavailable." }, { status: 500 });
    }

    throw new Error(`Unexpected path: ${path}`);
  });

  assert.equal(model.googleNotice.failed, true, "googleNotice stays in failed state");
  assert.match(model.googleNotice.message, /Calendar list unavailable\./u);
  assert.notEqual(model.googleNotice.message, "Google Calendar connected.");
  assert.equal(model.google?.configured, true, "google section stays configured so the error and retry control stay visible");
  assert.equal(model.settings, true, "google settings stays open so the error and retry control stay visible");
});

test("null google status in bootstrap keeps the disclosure visible with the error and retry control", async t => {
  const model = await runEventsBootstrap(t, "https://tiger.test/events?google=connected", async path => {
    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: null,
        events: [],
        nextCursor: null,
      });
    }

    throw new Error(`Unexpected path: ${path}`);
  });

  assert.equal(model.google, null);
  assert.equal(model.googleNotice.failed, true);
  assert.equal(model.googleNotice.message, "The calendar connection could not be checked.");
  assert.equal(model.settings, true);
  assert.equal(googleSectionHidden(model), false, "google section stays visible when google status is null and an error notice exists");
  assert.equal(
    googleSectionHidden({
      google: { configured: false, connected: false, autoSyncCalendarId: null, disconnectPending: false },
      googleNotice: { message: "", failed: false },
    }),
    true,
    "google section stays hidden when unconfigured and no error notice exists",
  );
});

test("google=connected does not claim connected when bootstrap reports a disconnected account", async t => {
  const model = await runEventsBootstrap(t, "https://tiger.test/events?google=connected", async path => {
    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: { configured: true, connected: false, autoSyncCalendarId: null, disconnectPending: false },
        events: [],
        nextCursor: null,
      });
    }

    throw new Error(`Unexpected path: ${path}`);
  });

  assert.equal(model.google?.connected, false);
  assert.equal(model.googleNotice.message, "");
  assert.equal(model.settings, true);
});

test("Google Calendar list fetch is deferred on startup, deduplicated while in flight, and retried after errors", async t => {
  const calls: string[] = [];
  let pendingCalendars: ReturnType<typeof Promise.withResolvers<Response>> | null = null;
  let failCalendars = false;

  const session = await startEventsSession(t, "https://tiger.test/events", async path => {
    calls.push(path);

    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: { configured: true, connected: true, autoSyncCalendarId: "cal-2", disconnectPending: false },
        events: [],
        nextCursor: null,
      });
    }

    if (path === "google/status") {
      return Response.json({ configured: true, connected: true, autoSyncCalendarId: "cal-2", disconnectPending: false });
    }

    if (path === "google/calendars") {
      if (pendingCalendars !== null) return pendingCalendars.promise;

      if (failCalendars) return Response.json({ message: "Calendar list unavailable." }, { status: 500 });

      return Response.json({ calendars: [{ id: "cal-1", name: "First" }, { id: "cal-2", name: "Raid" }] });
    }

    throw new Error(`Unexpected path: ${path}`);
  });

  assert.deepEqual(calls, ["bootstrap"]);
  assert.equal(session.getModel().google?.connected, true);
  assert.equal(googleSectionHidden(session.getModel()), false);
  assert.deepEqual(session.getModel().calendars, []);

  pendingCalendars = Promise.withResolvers<Response>();
  session.emit(eventAction.Settings({ open: true }));
  session.emit(eventAction.Settings({ open: false }));
  session.emit(eventAction.Settings({ open: true }));
  assert.deepEqual(calls, ["bootstrap", "google/calendars"], "rapid toggles deduplicate the in-flight request");

  pendingCalendars.resolve(Response.json({ message: "Calendar list unavailable." }, { status: 500 }));
  pendingCalendars = null;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(session.getModel().googleNotice.failed, true);
  assert.match(session.getModel().googleNotice.message, /Calendar list unavailable\./u);

  failCalendars = false;
  session.emit(eventAction.Settings({ open: false }));
  session.emit(eventAction.Settings({ open: true }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls, ["bootstrap", "google/calendars", "google/calendars"]);
  assert.equal(session.getModel().googleNotice.failed, false);
  assert.equal(session.getModel().googleNotice.message, "");
  assert.deepEqual(session.getModel().calendars, [{ id: "cal-1", name: "First" }, { id: "cal-2", name: "Raid" }]);
  assert.equal(session.getModel().autoCalendar, "cal-2");
  assert.equal(session.getModel().eventCalendar, "cal-2");

  session.emit(eventAction.Settings({ open: false }));
  session.emit(eventAction.Settings({ open: true }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls, ["bootstrap", "google/calendars", "google/calendars"], "reopening after load reuses cached calendars");

  session.emit(click("google-refresh"));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls, ["bootstrap", "google/calendars", "google/calendars", "google/status", "google/calendars"]);
  assert.equal(session.getModel().googleNotice.message, "Connection updated.");
});

test("opening a published event loads Google calendars on demand for connected users", async t => {
  const calls: string[] = [];

  const publishedEvent = Schema.decodeUnknownSync(guildEventSchema)({
    id: "20",
    creatorId: "1",
    title: "Dungeon",
    description: "Run",
    kind: "dungeon",
    startsAt: "2030-06-11T18:30:00Z",
    endsAt: "2030-06-11T19:30:00Z",
    timeZone: "UTC",
    channelId: "3",
    version: 1,
    status: "published",
    capacity: 5,
    options: [{ id: "tank", label: "Tank", capacity: 1 }],
    repeat: null,
    reminderMinutes: [15],
  });

  const session = await startEventsSession(t, "https://tiger.test/events", async path => {
    calls.push(path);

    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: { configured: true, connected: true, autoSyncCalendarId: "cal-1", disconnectPending: false },
        events: [publishedEvent],
        nextCursor: null,
      });
    }

    if (path === "events/20") return Response.json(publishedEvent);

    if (path === "google/calendars") return Response.json({ calendars: [{ id: "cal-1", name: "First" }] });

    throw new Error(`Unexpected path: ${path}`);
  });

  assert.deepEqual(calls, ["bootstrap"]);
  session.emit(eventAction.Open({ id: "20", area: "agenda" }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls.filter(path => path === "google/calendars").length, 1);
  assert.deepEqual(session.getModel().calendars, [{ id: "cal-1", name: "First" }]);
  assert.equal(session.getModel().eventCalendar, "cal-1");
});

test("reopening settings during disconnect does not invalidate the disconnected status update", async t => {
  const calendarResolvers: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];
  let statusResolver: ReturnType<typeof Promise.withResolvers<Response>> | null = null;

  const session = await startEventsSession(t, "https://tiger.test/events", async path => {
    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: { configured: true, connected: true, autoSyncCalendarId: "cal-1", disconnectPending: false },
        events: [],
        nextCursor: null,
      });
    }

    if (path === "google/calendars") {
      const deferred = Promise.withResolvers<Response>();
      calendarResolvers.push(deferred);

      return deferred.promise;
    }

    if (path === "google/disconnect") {
      return Response.json({ ok: true });
    }

    if (path === "google/status") {
      statusResolver = Promise.withResolvers<Response>();

      return statusResolver.promise;
    }

    throw new Error(`Unexpected path: ${path}`);
  });

  session.emit(eventAction.Settings({ open: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calendarResolvers.length, 1);

  session.emit(click("google-disconnect"));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(statusResolver !== null);

  session.emit(eventAction.Settings({ open: false }));
  session.emit(eventAction.Settings({ open: true }));
  await new Promise(resolve => setTimeout(resolve, 10));

  for (const resolver of calendarResolvers) {
    resolver.resolve(Response.json({ error: "Google Calendar is not connected." }, { status: 409 }));
  }

  await new Promise(resolve => setTimeout(resolve, 10));

  const pendingStatus: ReturnType<typeof Promise.withResolvers<Response>> = statusResolver;
  pendingStatus.resolve(Response.json({ configured: true, connected: false, autoSyncCalendarId: null, disconnectPending: false }));
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(session.getModel().google?.connected, false);
  assert.deepEqual(session.getModel().calendars, []);
  assert.equal(session.getModel().calendarsLoading, false);
  assert.equal(session.getModel().googleNotice.failed, false);
  assert.match(session.getModel().googleNotice.message, /Google Calendar disconnected\./u);
});

test("a late calendar list 409 started during disconnect POST does not invalidate the disconnected status update", async t => {
  const calendarResolvers: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];
  let disconnectResolver: ReturnType<typeof Promise.withResolvers<Response>> | null = null;
  let statusResolver: ReturnType<typeof Promise.withResolvers<Response>> | null = null;

  const session = await startEventsSession(t, "https://tiger.test/events", async path => {
    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: { configured: true, connected: true, autoSyncCalendarId: "cal-1", disconnectPending: false },
        events: [],
        nextCursor: null,
      });
    }

    if (path === "google/calendars") {
      const deferred = Promise.withResolvers<Response>();
      calendarResolvers.push(deferred);

      return deferred.promise;
    }

    if (path === "google/disconnect") {
      disconnectResolver = Promise.withResolvers<Response>();

      return disconnectResolver.promise;
    }

    if (path === "google/status") {
      statusResolver = Promise.withResolvers<Response>();

      return statusResolver.promise;
    }

    throw new Error(`Unexpected path: ${path}`);
  });

  session.emit(eventAction.Settings({ open: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  calendarResolvers[0]?.resolve(Response.json({ message: "Temporary failure." }, { status: 500 }));
  await new Promise(resolve => setTimeout(resolve, 10));

  session.emit(click("google-disconnect"));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(disconnectResolver !== null);

  session.emit(eventAction.Settings({ open: false }));
  session.emit(eventAction.Settings({ open: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calendarResolvers.length, 2);

  const pendingDisconnect: ReturnType<typeof Promise.withResolvers<Response>> = disconnectResolver;
  pendingDisconnect.resolve(Response.json({ ok: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(statusResolver !== null);

  calendarResolvers[1]?.resolve(Response.json({ error: "Google Calendar is not connected." }, { status: 409 }));
  await new Promise(resolve => setTimeout(resolve, 10));

  const pendingStatus: ReturnType<typeof Promise.withResolvers<Response>> = statusResolver;
  pendingStatus.resolve(Response.json({ configured: true, connected: false, autoSyncCalendarId: null, disconnectPending: false }));
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(session.getModel().google?.connected, false);
  assert.deepEqual(session.getModel().calendars, []);
  assert.equal(session.getModel().calendarsLoading, false);
  assert.equal(session.getModel().googleNotice.failed, false);
  assert.match(session.getModel().googleNotice.message, /Google Calendar disconnected\./u);
});

test("publishing an open draft loads Google calendars so event sync controls appear", async t => {
  const calls: string[] = [];

  const draftEvent = Schema.decodeUnknownSync(guildEventSchema)({
    id: "20",
    creatorId: "1",
    title: "Draft raid",
    description: "Run",
    kind: "dungeon",
    startsAt: "2030-06-11T18:30:00Z",
    endsAt: "2030-06-11T19:30:00Z",
    timeZone: "UTC",
    channelId: "3",
    version: 1,
    status: "draft",
    capacity: 5,
    options: [{ id: "tank", label: "Tank", capacity: 1 }],
    repeat: null,
    reminderMinutes: [15],
  });

  const publishedEvent = { ...draftEvent, status: "published" as const, version: 2, deliveryStatus: "posted" as const };

  const session = await startEventsSession(t, "https://tiger.test/events", async path => {
    calls.push(path);

    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: { configured: true, connected: true, autoSyncCalendarId: "cal-1", disconnectPending: false },
        events: [draftEvent],
        nextCursor: null,
      });
    }

    if (path === "events/20") return Response.json(draftEvent);

    if (path === "events/20/publish") return Response.json(publishedEvent);

    if (path === "google/calendars") return Response.json({ calendars: [{ id: "cal-1", name: "First" }] });

    throw new Error(`Unexpected path: ${path}`);
  });

  session.emit(eventAction.Open({ id: "20", area: "agenda" }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls.filter(path => path === "google/calendars").length, 0, "draft does not load calendars before publishing");

  session.emit(click("publish"));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(session.getModel().selected?.status, "published");
  assert.equal(calls.filter(path => path === "google/calendars").length, 1, "publishing loads calendars for the open event");
  assert.deepEqual(session.getModel().calendars, [{ id: "cal-1", name: "First" }]);
  assert.equal(session.getModel().eventCalendar, "cal-1");
});

test("opening settings tracks calendar loading state until the list finishes", async t => {
  const pendingCalendars = Promise.withResolvers<Response>();

  const session = await startEventsSession(t, "https://tiger.test/events", async path => {
    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: { configured: true, connected: true, autoSyncCalendarId: null, disconnectPending: false },
        events: [],
        nextCursor: null,
      });
    }

    if (path === "google/calendars") return pendingCalendars.promise;

    throw new Error(`Unexpected path: ${path}`);
  });

  assert.equal(session.getModel().calendarsLoading, false);
  session.emit(eventAction.Settings({ open: true }));
  assert.equal(session.getModel().calendarsLoading, true);

  pendingCalendars.resolve(Response.json({ calendars: [] }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(session.getModel().calendarsLoading, false);
  assert.deepEqual(session.getModel().calendars, []);
});
