import { eventAttempts, eventVersionBody, type AttemptStorage } from "../lib/event-request-state.ts";
import { signupAttempts, signupResponsePolicy } from "../lib/signup-attempt.ts";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  addCalendarDays,
  rosterAccessRecovery,
  calendarDates,
  eventAddMinutes,
  eventChannelName,
  eventCurrentDate,
  eventInstant,
  eventTimeValue,
  eventBootstrapSchema,
  eventInitialData,
  moveEventMonth,
  scheduleEvents,
  eventSignupClosed,
  eventAccessWasLost,
  eventCanManage,
  eventStateLabel,
  type EventPeriod,
  type GuildEvent,
} from "../lib/events.ts";
import { GOOGLE_CHECK_FAILED, mountEvents, upcomingRuns, type EventLazyViews } from "./events-ui.ts";
import { initialModel, blank, eventAction, type Fields, type Model, type EventAction, type Notice, type Click } from "./events-model.ts";
import type {
  changeField as ChangeField,
  editorDirty as EditorDirty,
  editorView as EditorView,
  newFields as NewFields,
  validateEditor as ValidateEditor,
} from "./events-editor.ts";
import type { raidRosters as RaidRosters } from "./raid-rosters.ts";
import type { readRosterStream as ReadRosterStream } from "../lib/roster-stream.ts";
import { eventOperations, type EventOperation, type EventRequestOptions, type RunEndpoint } from "./event-operations.ts";

import type { EventTransport } from "../lib/event-transport.ts";

interface EditorModule {
  readonly newFields: typeof NewFields;
  readonly changeField: typeof ChangeField;
  readonly editorView: typeof EditorView;
  readonly editorDirty: typeof EditorDirty;
  readonly validateEditor: typeof ValidateEditor;
}

interface RosterStreamModule {
  readonly readRosterStream: typeof ReadRosterStream;
}

type RostersController = ReturnType<typeof RaidRosters>;

const SERVER_NO_ANSWER = "The guild server did not answer. Your signups are safe.";

const SESSION_ENDED = "Your Discord session ended.";

const EVENT_SESSION_ENDED = "The event session ended.";

const decodeFailureBody = Schema.decodeUnknownOption(
  Schema.Struct({ error: Schema.optional(Schema.String), message: Schema.optional(Schema.String) }),
);

class EventRefreshError extends Error {
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

function tabStorage(): AttemptStorage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

export interface EventLoaders {
  readonly editor?: () => Promise<EditorModule>;
  readonly rosters?: () => Promise<{ readonly raidRosters: typeof RaidRosters }>;
  readonly rosterStream?: () => Promise<RosterStreamModule>;
}

export function startEvents(
  app: HTMLElement,
  transport: EventTransport,
  mount: typeof mountEvents = mountEvents,
  loaders: EventLoaders = {},
): void {
  const loadEditorModule = loaders.editor ?? (() => import("./events-editor.ts"));
  const loadRostersModule = loaders.rosters ?? (() => import("./raid-rosters.ts"));
  const loadRosterStreamModule = loaders.rosterStream ?? (() => import("../lib/roster-stream.ts"));
  const container = app.querySelector<HTMLElement>("[data-events-root]");

  if (!container) throw new Error("Missing Events root.");
  const viewerTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const currentMonth = () => eventCurrentDate(viewerTimeZone).slice(0, 7);
  const initial = initialModel(transport.surface === "activity", currentMonth());
  const lazyViews: EventLazyViews = {};
  const views = mount(container, initial, onEmit, lazyViews);

  app.querySelector("[data-events-startup]")?.remove();

  const { get, patch, focus } = views;
  const listeners = new AbortController();
  const { signal: lifecycleSignal } = listeners;
  const pages = new Map<EventPeriod, { ids: Set<string>; nextCursor: string | null; count: number }>();
  let rosters: RostersController | null = null;
  let rostersPromise: Promise<RostersController> | null = null;
  let rosterRequest = 0;
  let editorModule: EditorModule | null = null;
  let editorPromise: Promise<EditorModule> | null = null;
  let editorRequest = 0;
  let editorBaseline: Fields | null = null;
  let rosterStreamModule: RosterStreamModule | null = null;
  let rosterStreamPromise: Promise<RosterStreamModule> | null = null;
  let privateRevision = 0;
  let creationAttempt: { payload: string; key: string } | null = null;
  const signupAttempt = signupAttempts();
  const cancellationAttempt = eventAttempts("cancellation", tabStorage());
  const publicationAttempt = eventAttempts("publication", tabStorage());
  let detailRefresh: AbortController | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshFailures = 0;
  let lastFocusRefresh = 0;
  let googleLoaded = false;
  let googleStatusTicket = 0;
  let googleListTicket = 0;
  let googleStatusPending = 0;

  const emptyCalendars: Partial<Model> = { calendars: [], calendarsLoading: false, autoCalendar: "", eventCalendar: "" };

  function markAccessFailed() {
    if (get().access !== "expired" && get().access !== "denied") patch({ access: "failed" });
  }

  function say(target: Notice, message: string, failed = false) {
    patch({ [target]: { message, failed } });
  }

  function onEmit(message: EventAction): void {
    try {
      handleAction(message);
    } catch (cause) {
      reportError(cause);
      const target = get().editor ? "editorNotice" : get().selected ? "detailNotice" : "notice";
      const text = cause instanceof Error ? cause.message : "The request failed. Try again.";

      if (get().board.open && !get().editor && rosters) rosters.message(text);
      else say(target, text, true);
    }
  }

  function stopDetailRefresh(): void {
    clearTimeout(refreshTimer);
    detailRefresh?.abort();
    detailRefresh = null;
  }

  function clearDetail() {
    editorRequest++;
    stopDetailRefresh();
    patch({ selected: null, cancelChoice: null, link: "", retryCancel: false, retryPublish: false });
  }

  function clearPrivateData(reason: "session" | "pagehide" = "session") {
    rosterRequest++;
    editorRequest++;
    googleStatusTicket++;
    googleListTicket++;
    googleLoaded = false;
    googleStatusPending = 0;
    editorBaseline = null;
    rosters?.clear();
    stopDetailRefresh();
    privateRevision++;
    transport.clear();
    pages.clear();
    creationAttempt = null;
    signupAttempt.clear();

    if (reason === "session") {
      cancellationAttempt.clear();
      publicationAttempt.clear();
    }

    const { browse, height, top, view, kind, month } = get();
    patch({ ...initialModel(initial.activity, month), notice: blank, browse, height, top, view, kind });
  }

  async function loadRosterStream(): Promise<RosterStreamModule> {
    if (rosterStreamModule) return rosterStreamModule;

    if (!rosterStreamPromise) {
      rosterStreamPromise = (async () => {
        try {
          const loaded = await loadRosterStreamModule();
          rosterStreamModule = loaded;

          return loaded;
        } catch (cause) {
          rosterStreamPromise = null;
          throw cause;
        }
      })();
    }

    return rosterStreamPromise;
  }

  async function loadEditor(): Promise<EditorModule> {
    if (editorModule) return editorModule;

    if (!editorPromise) {
      editorPromise = (async () => {
        try {
          const loaded = await loadEditorModule();
          editorModule = loaded;
          lazyViews.editorView = loaded.editorView;

          return loaded;
        } catch (cause) {
          editorPromise = null;
          throw cause;
        }
      })();
    }

    return editorPromise;
  }

  async function loadRosters(): Promise<RostersController> {
    if (rosters) return rosters;

    if (!rostersPromise) {
      rostersPromise = (async () => {
        try {
          const loaded = await loadRostersModule();

          if (lifecycleSignal.aborted) throw new DOMException("The event page closed.", "AbortError");
          const controller = loaded.raidRosters(views, request, () => openEditor(null, "raid"), lifecycleSignal);
          rosters = controller;
          lazyViews.rosterView = controller.view;

          return controller;
        } catch (cause) {
          rostersPromise = null;
          throw cause;
        }
      })();
    }

    return rostersPromise;
  }

  async function openRosters(eventId?: string): Promise<void> {
    if (!get().session?.canManageRosters || get().board.open) return;
    editorRequest++;

    if (rosters) {
      await rosters.open(eventId);

      return;
    }

    const revision = privateRevision;
    const ticket = ++rosterRequest;

    try {
      const controller = await loadRosters();

      if (
        revision !== privateRevision ||
        ticket !== rosterRequest ||
        !get().session?.canManageRosters ||
        get().editor !== null ||
        get().selected !== null
      )
        return;
      await controller.open(eventId);
    } catch (cause) {
      if (revision !== privateRevision || ticket !== rosterRequest) return;
      reportError(cause);
      say("notice", cause instanceof Error ? errorText(cause) : "Could not load raid rosters. Try again.", true);
    }
  }

  async function request<Result>(
    { method, path, decode, recovery, timeoutMs }: EventOperation<Result>,
    { body, key, signal, onText, onRefusal }: EventRequestOptions = {},
  ): Promise<Result> {
    const revision = privateRevision;
    const { session } = get();
    const headers = new Headers({ Accept: onText ? "application/x-ndjson" : "application/json" });

    if (method !== "GET") {
      if (session === null) throw new Error("Sign in with Discord to continue.");
      headers.set("X-CSRF-Token", session.csrfToken);
    }

    if (body !== undefined) headers.set("Content-Type", "application/json");

    if (key !== undefined) headers.set("Idempotency-Key", key);

    const deadline = AbortSignal.timeout(timeoutMs);

    const init: RequestInit = {
      method,
      headers,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
    };

    if (body !== undefined) init.body = body;
    const raw = await transport.request(path, init);
    const response = onText ? await (await loadRosterStream()).readRosterStream(raw, onText) : raw;

    signal?.throwIfAborted();

    if (revision !== privateRevision) throw new DOMException(EVENT_SESSION_ENDED, "AbortError");

    if (!response.ok) {
      const signupPolicy = onRefusal === undefined ? undefined : signupResponsePolicy(response);

      if (signupPolicy?.refused) onRefusal?.();

      const keepNewRun = recovery === "new-run" && [403, 503].includes(response.status);
      const keepGoogle = response.status === 503 && recovery === "google";
      const rosterRequest = recovery === "roster";
      const keepRoster = response.status === 503 && rosterRequest;

      if (keepNewRun || keepGoogle) {
        const checked = await request(eventOperations.session);

        if (checked.memberId !== get().session?.memberId) {
          clearPrivateData();
          throw new Error("Your session changed. Sign in again.");
        }

        patch({ session: checked });
        await loadEvents();
        const { editing, events, selected, editor } = get();

        const canKeepEditor =
          editing === null || events.some((event) => event.id === editing.id && eventCanManage(event, checked));

        if ((keepNewRun || editor) && !canKeepEditor) clearPrivateData();
        else if (keepNewRun || (selected && !events.some((event) => event.id === selected.id))) clearDetail();
      } else if (
        !keepRoster &&
        ((signupPolicy?.clearSession ?? [401, 403, 503].includes(response.status)) || eventAccessWasLost(path, response.status))
      ) {
        clearPrivateData();

        if (rosterRequest) say("notice", rosterAccessRecovery(response.status, transport.surface).message, true);
        let nextAccess: Model["access"] = "failed";

        if (response.status === 401) nextAccess = "expired";
        else if (response.status === 403) nextAccess = "denied";
        patch({ access: nextAccess });
      }

      const failure = decodeFailureBody(await response.json().catch(() => null));

      const fallback =
        Match.value(response.status).pipe(
          Match.when(401, () => SESSION_ENDED),
          Match.when(403, () => "Your Discord account is not in Tiger Team right now. If that is wrong, ask an officer."),
          Match.when(503, () => recovery === "google"
            ? "Google Calendar is unavailable. Try again shortly."
            : SERVER_NO_ANSWER),
          Match.when(409, () => "This event changed. Close the form and open it again before you save."),
          Match.orElse(() => SERVER_NO_ANSWER),
        );

      const message = Option.isSome(failure) ? (failure.value.message ?? failure.value.error ?? fallback) : fallback;

      if (response.status === 429) {
        const retry = response.headers.get("Retry-After");
        const seconds = retry === null ? NaN : Number(retry);
        const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retry ?? "") - Date.now();

        throw new EventRefreshError(message, Number.isFinite(delay) ? Math.max(5000, Math.min(delay, 300_000)) : 30_000);
      }

      throw new Error(message);
    }

    const parsed = decode(await response.json());

    signal?.throwIfAborted();

    if (revision !== privateRevision) throw new DOMException(EVENT_SESSION_ENDED, "AbortError");

    if (Option.isNone(parsed)) throw new Error("The event response could not be read. Refresh and try again.");

    return parsed.value;
  }

  function errorText(error: Error): string {
    if (error.name === "TimeoutError") return "The guild server took too long to answer. Your signups are safe.";

    return error instanceof TypeError ? "Could not reach the guild server. Your signups are safe." : error.message;
  }

  async function act(run: () => Promise<void | (() => void)>, target: Notice = "notice") {
    if (get().working) return;
    stopDetailRefresh();
    patch({ working: true });

    const progress = window.setTimeout(() => {
      patch({ progress: target });
      say(target, "Working…");
    }, 400);

    let afterUnlock: void | (() => void);

    try {
      afterUnlock = await run();
    } catch (cause) {
      const { session, editor, selected } = get();
      const visible = target === "editorNotice" && !editor ? (selected ? "detailNotice" : "notice") : target;
      say(
        !session ? "notice" : visible,
        cause instanceof Error ? errorText(cause) : SERVER_NO_ANSWER,
        true,
      );

      if (!session) markAccessFailed();

      afterUnlock = undefined;
    } finally {
      window.clearTimeout(progress);

      if (get()[target].message === "Working…") say(target, "");
      patch({ working: false, progress: "" });
      scheduleDetailRefresh();
    }

    afterUnlock?.();
  }

  function drawSchedule() {
    const { session, period } = get();
    const current = !session?.canManage && (period === "drafts" || period === "scheduled") ? "upcoming" : period;
    const page = pages.get(current);
    const upcoming = pages.get("upcoming");
    patch({
      period: current,
      displayedPeriod: current,
      activeIds: [...(page?.ids ?? [])],
      upcomingIds: [...(upcoming?.ids ?? [])],
      loaded: !!page,
      more: !!page?.nextCursor,
      upcomingMore: !!upcoming?.nextCursor,
      now: new Date().toISOString(),
    });
  }

  function mergeEvents(incoming: readonly GuildEvent[]): void {
    const saved = new Map(get().events.map((event) => [event.id, event]));

    for (const event of incoming) {
      const previous = saved.get(event.id);

      if (previous === undefined || event.version >= previous.version) saved.set(event.id, event);
    }

    patch({ events: [...saved.values()] });
  }

  function pruneEvents(): void {
    const readable = new Set([...pages.values()].flatMap((page) => [...page.ids]));

    patch({ events: get().events.filter((event) => readable.has(event.id)) });
  }

  async function loadEvents(signal?: AbortSignal, more = false): Promise<void> {
    const currentPeriod = get().period;
    const previous = pages.get(currentPeriod);

    if (more && (previous === undefined || previous.nextCursor === null)) return;
    let cursor = more ? (previous?.nextCursor ?? null) : null;
    let nextCursor: string | null = null;
    const loaded: GuildEvent[] = [];
    const count = more ? 1 : (previous?.count ?? 1);

    for (let index = 0; index < count; index++) {
      const params = new URLSearchParams({ period: currentPeriod });

      if (cursor !== null) params.set("cursor", cursor);
      const page = await request(eventOperations.list(params), { signal });

      loaded.push(...page.events);
      nextCursor = page.nextCursor;

      if (nextCursor === null) break;
      cursor = nextCursor;
    }

    signal?.throwIfAborted();

    if (get().period !== currentPeriod) return;
    mergeEvents(loaded);
    const ids = new Set(more ? previous?.ids : []);

    for (const event of loaded) ids.add(event.id);
    pages.set(currentPeriod, { ids, nextCursor, count: more ? (previous?.count ?? 0) + 1 : count });
    pruneEvents();
    drawSchedule();
  }

  function updateEvent(event: GuildEvent, withdrawn = false): void {
    patch({ events: [...get().events.filter((saved) => saved.id !== event.id), event] });

    for (const [savedPeriod, page] of pages) {
      if (scheduleEvents([event], savedPeriod, new Date().toISOString()).length > 0) page.ids.add(event.id);
      else page.ids.delete(event.id);
    }

    drawSchedule();
    drawEvent(event, withdrawn);
  }

  function drawEvent(event: GuildEvent, withdrawn = false) {
    const { session, selected, cancelChoice } = get();
    const retry = session && cancellationAttempt.forEvent(event.id, session.memberId);
    const publish = session && publicationAttempt.forEvent(event.id, session.memberId);
    const manages = eventCanManage(event, session);
    const retryPublish = !!publish && session?.canManage === true && event.status !== "cancelled";

    if (retry && !manages) cancellationAttempt.clear();

    if (publish && !retryPublish) publicationAttempt.clear();
    const choice = selected?.id === event.id && event.status !== "cancelled" ? cancelChoice : null;
    patch({
      selected: event,
      withdrawn,
      detailTime: new Date().toISOString(),
      link: "",
      retryPublish,
      retryCancel: !!retry && manages,
      cancelChoice: manages ? (retry ?? choice) : null,
    });

    if (event.status !== "draft") ensureGoogleCalendars();
  }

  function openEvent(event: GuildEvent) {
    editorRequest++;
    rosterRequest++;
    stopDetailRefresh();
    drawEvent(event);
    patch({ notice: blank, detailNotice: blank });
    const url = new URL(location.href);
    url.searchParams.set("event", event.id);
    history.replaceState(null, "", url);
  }

  function scheduleDetailRefresh(delay = 5000) {
    clearTimeout(refreshTimer);
    const { session, selected, working } = get();

    if (!session || !selected || document.hidden || working) return;
    refreshTimer = setTimeout(() => {
      if (get().selected === selected) void refreshDetail(selected);
    }, delay);
  }

  async function backgroundRead(read: (signal: AbortSignal) => Promise<void>, target: Notice): Promise<void> {
    if (!get().session || get().working || document.hidden || detailRefresh !== null) return;
    clearTimeout(refreshTimer);
    const controller = new AbortController();

    detailRefresh = controller;
    let delay = 5000;

    try {
      await read(controller.signal);
      refreshFailures = 0;
    } catch (cause) {
      if (controller.signal.aborted && (get().session !== null || (cause instanceof DOMException && cause.name === "AbortError")))
        return;
      refreshFailures++;
      delay =
        cause instanceof EventRefreshError ? cause.retryAfterMs : Math.min(60_000, 5000 * 2 ** Math.min(refreshFailures, 4));
      const visibleTarget = !get().session ? "notice" : target === "detailNotice" && !get().selected ? "pageNotice" : target;

      say(visibleTarget, cause instanceof Error ? errorText(cause) : "Updates could not load. Try again.", true);

      if (!get().session) markAccessFailed();
    } finally {
      if (detailRefresh === controller) {
        detailRefresh = null;
        scheduleDetailRefresh(delay);
      }
    }
  }

  async function readDetail(snapshot: GuildEvent, signal: AbortSignal) {
    const current = await request(eventOperations.read(snapshot.id), { signal });

    const { selected, detailTime } = get();

    if (selected !== snapshot) return;
    const now = new Date().toISOString();

    if (
      JSON.stringify(current) === JSON.stringify(snapshot) &&
      eventStateLabel(current, now) === eventStateLabel(current, detailTime) &&
      eventSignupClosed(current, now) === eventSignupClosed(current, detailTime)
    )
      return;
    updateEvent(current);
  }

  async function refreshDetail(snapshot: GuildEvent): Promise<void> {
    await backgroundRead((signal) => readDetail(snapshot, signal), "detailNotice");
  }

  async function refreshSchedule(): Promise<void> {
    if (!get().session || get().working || document.hidden || detailRefresh !== null) return;
    const { period } = get();
    const current = pages.get(period);

    pages.clear();

    if (current !== undefined) pages.set(period, current);
    pruneEvents();
    await backgroundRead(async (signal) => {
      const checked = await request(eventOperations.session, { signal });

      if (checked.memberId !== get().session?.memberId) {
        clearPrivateData();
        throw new Error("The Discord account changed. Connect again.");
      }

      patch({ session: checked });
      rosters?.setAccess(checked.canManageRosters === true);

      if (!checked.canManage) {
        publicationAttempt.clear();
        pages.delete("drafts");
        pages.delete("scheduled");

        if (period === "drafts" || period === "scheduled") patch({ period: "upcoming" });
        pruneEvents();
      }

      await loadEvents(signal);

      const { editing, editor } = get();

      if (editing && editor) {
        const current = await request(eventOperations.read(editing.id), { signal });

        if (!eventCanManage(current, get().session) || current.status === "cancelled") {
          editorBaseline = null;
          patch({ editor: null, editing: null, editorDiscard: false, editorInvalid: [], editorTouched: "" });
        } else if (current.version !== editing.version)
          say("editorNotice", "This run changed. Your entries are kept. Close and reopen the form before you save.", true);
      }

      const { selected } = get();

      if (selected) await readDetail(selected, signal);
      say("pageNotice", "");
    }, "pageNotice");
  }

  async function signup(optionId: string | null): Promise<void | (() => void)> {
    const { selected } = get();

    if (selected === null) return;
    const eventId = selected.id;

    const event = await signupAttempt.run(eventId, optionId, (key, onRefusal) =>
      request(eventOperations.signup(eventId), { body: JSON.stringify({ optionId }), key, onRefusal }),
    );

    updateEvent(event, optionId === null);
    say("detailNotice", "");

    return () => focus(optionId === null ? "signup-title" : "signup-" + optionId);
  }

  const googleError = (cause: unknown) => (cause instanceof Error ? errorText(cause) : GOOGLE_CHECK_FAILED);

  async function loadGoogle(status?: Model["google"], deferred = false): Promise<void> {
    const revision = privateRevision;
    const fetchStatus = status === undefined;
    const statusTicket = fetchStatus ? ++googleStatusTicket : googleStatusTicket;
    const listTicket = ++googleListTicket;
    let resolved = status ?? get().google;
    const stale = () => revision !== privateRevision || listTicket !== googleListTicket;

    if (fetchStatus) {
      googleStatusPending++;

      if (resolved?.connected) patch({ calendarsLoading: true });
    }

    try {
      let google: Model["google"];

      try {
        google = fetchStatus ? await request(eventOperations.googleStatus) : status;
      } finally {
        if (fetchStatus) googleStatusPending--;
      }

      if (revision !== privateRevision || statusTicket !== googleStatusTicket) return;

      if (!google) throw new Error(GOOGLE_CHECK_FAILED);
      resolved = google;

      if (!google.connected) {
        if (!stale()) {
          googleLoaded = false;
          patch({ ...emptyCalendars, google });
        }

        return;
      }

      patch({ google, calendarsLoading: true });
      const { calendars } = await request(eventOperations.googleCalendars);

      if (stale() || !get().google?.connected) return;
      googleLoaded = true;

      const restore = (value: string) =>
        calendars.some((calendar) => calendar.id === value) ? value : (google.autoSyncCalendarId ?? "");

      patch({ google, calendars, calendarsLoading: false, autoCalendar: restore(get().autoCalendar), eventCalendar: restore(get().eventCalendar) });
    } catch (cause) {
      if (!stale()) {
        googleLoaded = false;
        patch(deferred ? emptyCalendars : { ...emptyCalendars, google: resolved });
      }

      throw cause;
    }
  }

  function ensureGoogleCalendars(): void {
    const { session, google, calendarsLoading } = get();

    if (transport.surface !== "website" || !session || !google?.connected || googleLoaded || calendarsLoading || googleStatusPending > 0) return;

    const revision = privateRevision;
    const load = loadGoogle(google, true);
    const listTicket = googleListTicket;
    const current = () => revision === privateRevision && listTicket === googleListTicket;

    void load
      .then(() => { if (current() && get().googleNotice.failed) say("googleNotice", ""); })
      .catch((cause) => {
        const message = googleError(cause);

        if (!get().session) {
          if (revision === privateRevision) markAccessFailed();
          else if (get().access !== "loading") return;
          else patch({ access: "failed" });
          say("notice", message, true);
        } else if (current()) say("googleNotice", message, true);
      });
  }

  function googleCalendarUrl(value: string): string {
    const url = new URL(value);

    if (url.protocol !== "https:" || !["calendar.google.com", "www.google.com"].includes(url.hostname))
      throw new Error("The calendar link could not be read.");

    return url.href;
  }

  function applyOpenEditor(loaded: EditorModule, event: GuildEvent | null, kind: string) {
    const { session } = get();

    if (!session || (event && (!eventCanManage(event, session) || event.status === "cancelled"))) return;
    stopDetailRefresh();
    const editor = loaded.newFields(event, kind);
    editorBaseline = { ...editor };
    patch({
      editing: event,
      editor,
      editorDiscard: false,
      editorInvalid: [],
      editorTouched: "",
      selected: null,
      picker: false,
      dateMonth: editor.startDate.slice(0, 7),
      dateFocus: editor.startDate,
      notice: blank,
      editorNotice: blank,
      detailNotice: blank,
    });
    focus("title");
  }

  async function openEditorAsync(
    event: GuildEvent | null,
    kind: string,
    revision: number,
    ticket: number,
    fromBoard: boolean,
    boardRaidId: number | null,
    boardChatOpen: boolean,
  ) {
    try {
      const loaded = await loadEditor();

      if (revision !== privateRevision || ticket !== editorRequest) return;

      if (event !== null) {
        const selected = get().selected;

        if (!selected || selected.id !== event.id || selected.status === "cancelled") return;
        applyOpenEditor(loaded, selected, kind);

        return;
      }

      const board = get().board;

      if (fromBoard !== board.open) return;

      if (fromBoard && ((board.raid?.id ?? null) !== boardRaidId || board.chat.open !== boardChatOpen || board.choices)) return;

      if (!fromBoard && get().selected !== null) return;
      applyOpenEditor(loaded, null, kind);
    } catch (cause) {
      if (revision !== privateRevision || ticket !== editorRequest) return;
      reportError(cause);
      const text = cause instanceof Error ? errorText(cause) : "Could not open the form. Try again.";

      if (get().board.open && rosters) rosters.message(text);
      else say(get().selected ? "detailNotice" : "notice", text, true);
    }
  }

  function openEditor(event: GuildEvent | null, kind = "dungeon") {
    const { session, board } = get();

    if (!session || (event && (!eventCanManage(event, session) || event.status === "cancelled"))) return;
    const fromBoard = board.open;

    if (!fromBoard) rosterRequest++;
    const ticket = ++editorRequest;

    if (editorModule) {
      applyOpenEditor(editorModule, event, kind);

      return;
    }

    void openEditorAsync(event, kind, privateRevision, ticket, fromBoard, board.raid?.id ?? null, board.chat.open);
  }

  async function saveEvent(): Promise<void> {
    const { editing, editor: fields } = get();

    if (!fields) return;
    const value = (name: keyof typeof fields) => String(fields[name]).trim();
    const timeZone = editing?.timeZone ?? viewerTimeZone;
    const startTime = eventTimeValue(value("startHour"), value("startMinute"), value("startPeriod"));

    if (startTime === null) throw new Error("Enter an hour from 1 to 12, a minute from 00 to 59, and AM or PM.");
    let startsAt: string;

    try {
      startsAt = eventInstant(`${value("startDate")}T${startTime}`, timeZone);
    } catch {
      throw new Error("Check the start date and time. A clock change can make a local time missing or repeated.");
    }

    const minutes = Number(value("durationMinutes"));

    if (!Number.isFinite(minutes) || minutes <= 0) throw new Error("Choose a duration.");

    const endsAt = eventAddMinutes(startsAt, minutes);

    const runKind = editing?.kind ?? fields.kind;
    const capacityText = runKind === "battleground" ? value("capacity") : "";
    const capacity = capacityText === "" ? null : Number(capacityText);

    if (runKind === "battleground" && capacity !== null && (!Number.isInteger(capacity) || capacity < 1 || capacity > 40))
      throw new Error("Choose 1 to 40 player places, or leave the limit empty.");
    const memberGroup = editing?.unofficial === true;
    const size = runKind === "raid" ? Number(memberGroup ? fields.raidSizeNumber : fields.raidSize) : 0;
    const roles = { tank: Number(fields.raidTank), healer: Number(fields.raidHealer), dps: Number(fields.raidDps) };

    if (runKind === "raid" && memberGroup && !(Number.isInteger(size) && size >= 10 && size <= 40))
      throw new Error("Choose a group size from 10 to 40 players.");

    if (runKind === "raid" && !memberGroup && roles.tank + roles.healer + roles.dps !== size)
      throw new Error(`The tank, healer and DPS places must add up to ${size}.`);

    const basic = {
      title: value("title"),
      description: value("description"),
      startsAt,
      endsAt,
      timeZone,
      reminder: runKind === "general" ? undefined : fields.reminder,
    };

    const repeat = fields.repeatWeekly ? { until: value("repeatUntil") || null } : null;

    const inputOf = () => {
      if (runKind === "battleground") return { ...basic, capacity };

      if (runKind !== "raid") return basic;

      if (memberGroup) return { ...basic, size };

      return editing === null
        ? { ...basic, size, roles, repeat, optional: fields.optional }
        : { ...basic, size, roles, optional: fields.optional };
    };

    const input = inputOf();

    const endpoint: RunEndpoint = Match.value(runKind).pipe(
      Match.withReturnType<RunEndpoint>(),
      Match.when("battleground", () => "battlegrounds"),
      Match.when("raid", () => "raids"),
      Match.orElse(() => "dungeons"),
    );

    let result: GuildEvent;

    if (editing === null) {
      const payload = JSON.stringify(input);

      if (creationAttempt?.payload !== `${endpoint}:${payload}`)
        creationAttempt = { payload: `${endpoint}:${payload}`, key: crypto.randomUUID() };
      result = await request(eventOperations.create(endpoint), { body: payload, key: creationAttempt.key });
      creationAttempt = null;
    } else {
      result = await request(eventOperations.update(endpoint, editing.id), {
        body: JSON.stringify({ ...input, expectedVersion: editing.version }),
      });
    }

    editorBaseline = null;
    patch({ editor: null, editing: null, editorDiscard: false, editorInvalid: [], editorTouched: "" });

    if (get().board.open) rosters?.back();
    updateEvent(result);

    if (!editing && result.kind === "raid" && !result.unofficial && get().session?.canManageRosters) {
      clearDetail();
      await openRosters(result.id);

      return;
    }

    say("editorNotice", "");

    const savedNotice = () => {
      if (editing !== null) return "Changes saved.";

      if (result.kind === "raid" && !result.unofficial && !result.optional) return "Raid saved. Confirm the roster in Discord.";

      return result.deliveryStatus === "posted"
        ? `Run posted in ${eventChannelName(result.kind, result.unofficial, result.optional)}.`
        : `Run saved. Posting to ${eventChannelName(result.kind, result.unofficial, result.optional)}.`;
    };

    say("detailNotice", savedNotice());
  }

  function closeDetail() {
    const { selected, opener } = get();

    if (!selected) return;
    clearDetail();
    cancellationAttempt.clear();
    publicationAttempt.clear();
    const url = new URL(location.href);
    url.searchParams.delete("event");
    history.replaceState(null, "", url);
    patch({ opener: null });
    focus(
      opener ? opener + "-" + selected.id : get().activeIds.includes(selected.id) ? "agenda-" + selected.id : "refresh",
      true,
    );
  }

  function choosePeriod(next: EventPeriod) {
    editorRequest++;
    rosterRequest++;
    const previous = get().displayedPeriod;
    patch({ period: next });
    stopDetailRefresh();

    if (pages.has(next)) {
      drawSchedule();
      scheduleDetailRefresh();

      return;
    }

    void backgroundRead(async (signal) => {
      try {
        await loadEvents(signal);
        say("pageNotice", "");
      } catch (error) {
        if (!signal.aborted && get().session && get().period === next) {
          patch({ period: previous });
          drawSchedule();
        }

        throw error;
      }
    }, "pageNotice");
  }

  async function publish() {
    const { selected, session } = get();

    if (selected === null || session?.canManage !== true) return;

    const choice = publicationAttempt.forEvent(selected.id, session.memberId) ?? {
      id: selected.id,
      memberId: session.memberId,
      version: selected.version,
      series: false,
    };

    publicationAttempt.save(choice);

    const result = await request(eventOperations.publish(choice.id), {
      body: eventVersionBody(choice.version),
      onRefusal: () => {
        publicationAttempt.clear();

        drawEvent(selected);
      },
    });

    publicationAttempt.clear();
    updateEvent(result);
    say(
      "detailNotice",
      result.deliveryStatus === "pending" ? "Event published. The Discord update is pending." : "Event published.",
    );
  }

  async function cancel() {
    const { selected, session, cancelChoice: choice } = get();

    if (choice === null || selected?.id !== choice.id) return;
    const { id, version, series } = choice;

    if (session === null) return;
    cancellationAttempt.save({ ...choice, memberId: session.memberId });

    const result = await request((series ? eventOperations.cancelSeries : eventOperations.cancel)(id), {
      body: eventVersionBody(version, series),
      onRefusal: () => {
        cancellationAttempt.clear();
        patch({ cancelChoice: null });

        drawEvent(selected);
      },
    });

    cancellationAttempt.clear();
    editorRequest++;
    patch({ cancelChoice: null });
    updateEvent(result);
    say(
      "detailNotice",
      series
        ? "Weekly raid stopped. Refresh the schedule to see the other cancelled weeks."
        : selected.kind !== "general"
          ? "Run cancelled. Signups are closed."
          : "Event cancelled. Signups are closed.",
    );
  }

  async function syncCalendar(name: Click) {
    const { selected, eventCalendar, autoCalendar } = get();

    if (name === "google-refresh") {
      await loadGoogle();
      say("googleNotice", "Connection updated.");
    } else if (name === "google-connect") {
      const result = await request(eventOperations.googleAuthorize, { body: "{}" });
      const url = new URL(result.url);

      if (url.protocol !== "https:" || url.hostname !== "accounts.google.com")
        throw new Error("The Google sign-in link could not be read.");
      location.assign(url.href);
    } else if (name === "google-disconnect") {
      await request(eventOperations.googleDisconnect, { body: "{}" });
      await loadGoogle();
      patch({ link: "" });
      say("googleNotice", "Google Calendar disconnected. Existing calendar copies remain in Google.");
    } else if (name === "google-sync") {
      if (!selected) return;

      if (!eventCalendar) throw new Error("Choose a calendar first.");

      const result = await request(eventOperations.googleSync, {
        body: JSON.stringify({ eventId: selected.id, calendarId: eventCalendar }),
      });

      patch({ link: googleCalendarUrl(result.url) });
      say("detailNotice", "Event synced to Google Calendar.");
    } else {
      const enable = name === "google-auto-save";
      const calendarId = enable ? autoCalendar : null;

      if (calendarId === "") throw new Error("Choose a calendar first.");
      await request(eventOperations.googleAutoSync, { body: JSON.stringify({ calendarId }) });
      await loadGoogle();
      say("googleNotice", enable ? "Automatic sync enabled." : "Automatic sync disabled.");
    }
  }

  function closeEditorImmediate() {
    editorRequest++;
    editorBaseline = null;
    patch({ editor: null, editing: null, picker: false, editorDiscard: false, editorInvalid: [], editorTouched: "" });
  }

  function requestCloseEditor() {
    const { editor } = get();

    if (!editor) return;

    if (editorModule?.editorDirty(editor, editorBaseline)) {
      patch({ editorDiscard: true, picker: false });
      focus("discard-no");

      return;
    }

    closeEditorImmediate();
  }

  function submitEditor() {
    const { editor, editing, editorTouched } = get();

    if (!editor) return;
    const problem = editorModule?.validateEditor(editor, editing, viewerTimeZone, editorTouched) ?? null;

    if (problem !== null) {
      patch({ editorInvalid: [...problem.invalid], editorDiscard: false });
      say("editorNotice", problem.message, problem.message !== "");
      focus(problem.focus);

      return;
    }

    patch({ editorInvalid: [], editorDiscard: false });
    void act(saveEvent, "editorNotice");
  }

  function handleClick(name: Click) {
    const { session, selected, editor, picker, dateMonth } = get();

    if (name === "retry-access") {
      patch({ access: "loading", notice: { message: "Loading runs.", failed: false } });
      void act(loadSession);
    } else if (name === "website-link")
      void transport
        .openWebsite()
        .catch(() => say("notice", "Discord could not open the website. Open tigerteam.gg/events in your browser.", true));
    else if (name === "create") openEditor(null);
    else if (name === "edit") openEditor(selected);
    else if (name === "close-detail") closeDetail();
    else if (name === "close-editor") requestCloseEditor();
    else if (name === "discard-yes") closeEditorImmediate();
    else if (name === "discard-no") {
      patch({ editorDiscard: false });
      focus("close-editor");
    } else if (name === "save") submitEditor();
    else if (name === "date-toggle" && editor) {
      const date = calendarDates(dateMonth).some((day) => day.date === editor.startDate) ? editor.startDate : dateMonth + "-01";
      patch({ picker: !picker, dateFocus: date });
      focus(picker ? "date-toggle" : "date-" + date);
    } else if (name === "pad-minute" && editor && /^\d$/u.test(editor.startMinute))
      patch({ editor: { ...editor, startMinute: "0" + editor.startMinute } });
    else if (name === "rosters-open") void openRosters();
    else if (name === "roster-create" && session?.canManageRosters) rosters?.create();
    else if (name === "plan-raid" && selected && session?.canManageRosters) {
      closeDetail();
      void openRosters(selected.id);
    } else if (name === "refresh") void refreshSchedule();
    else if (name === "load-more") {
      stopDetailRefresh();
      void backgroundRead((signal) => loadEvents(signal, true), "pageNotice");
    } else if (name === "publish") void act(publish, "detailNotice");
    else if (name === "cancel-yes") void act(cancel, "detailNotice");
    else if (name === "cancel-no") {
      cancellationAttempt.clear();
      patch({ cancelChoice: null, retryCancel: false });
      focus("cancel-event");
    } else if ((name === "cancel-series" || name === "cancel-event") && selected) {
      editorRequest++;
      patch({ cancelChoice: { id: selected.id, version: selected.version, series: name === "cancel-series" } });
      focus("cancel-yes");
    } else if (name === "logout" && session)
      void act(async () => {
        await transport.logout(session.csrfToken);
        clearPrivateData();
        patch({ access: "expired" });
        say("notice", "You are signed out.");
      });
    else if (name.startsWith("google-"))
      void act(() => syncCalendar(name), name === "google-sync" ? "detailNotice" : "googleNotice");
  }

  function handleAction(message: EventAction) {
    const m = get();

    if (Predicate.isTagged(message, "Browse")) {
      patch({ browse: message.open });

      if (!message.open) {
        editorRequest++;
        rosterRequest++;
        rosters?.closeAssistant();
      }

      return;
    }

    if (Predicate.isTagged(message, "Settings")) {
      patch({ settings: message.open });

      if (message.open) ensureGoogleCalendars();

      return;
    }

    if (m.working && !m.board.open && !Predicate.isTagged(message, "Field")) return;

    eventAction.matchOrElse(
      message,
      {
        Click: ({ name }) => handleClick(name),
        Period: ({ period }) => choosePeriod(period),
        Signup: ({ optionId }) => void act(() => signup(optionId), "detailNotice"),
        Open: ({ id, area }) => {
          const current = m.events.find((event) => event.id === id);

          if (!current) return;
          patch({ opener: area });
          openEvent(current);
          void refreshDetail(current);
        },
        ShowAll: () => {
          const target = upcomingRuns(m)[window.matchMedia("(max-width: 73.999rem)").matches ? 1 : 4];
          patch({ showAll: true });

          if (target) focus("my-runs-list-" + target.event.id);
        },
        Month: ({ step }) =>
          patch({ month: step === 0 ? currentMonth() : moveEventMonth(m.month, step), calendarDay: "" }),
        Field: (field) => {
          if (!m.editor) {
            rosters?.handle(field);

            return;
          }

          const nextEditor = editorModule ? editorModule.changeField(m.editor, field.name, field.value) : m.editor;
          const resetInvalid = field.name === "kind" || field.name === "raidSize";
          patch({
            editor: nextEditor,
            editorDiscard: false,
            editorTouched: field.name,
            editorInvalid: resetInvalid ? [] : m.editorInvalid.filter((item) => item !== field.name),
            editorNotice: resetInvalid ? blank : m.editorNotice,
          });
        },
        DateMonth: (move) =>
          m.editor
            ? patch({ dateMonth: moveEventMonth(m.dateMonth, move.step), dateFocus: m.editor.startDate })
            : rosters?.handle(move),
        PickDate: (pick) => {
          if (!m.editor) {
            rosters?.handle(pick);

            return;
          }

          patch({
            editor: { ...m.editor, startDate: pick.date },
            picker: false,
            editorDiscard: false,
            editorInvalid: m.editorInvalid.filter((item) => item !== "startDate"),
          });
          focus("startHour");
        },
        MoveDate: ({ date, days }) => {
          const next = addCalendarDays(date, days);
          patch({ dateMonth: next.slice(0, 7), dateFocus: next });
          focus("date-" + next);
        },
      },
      (forwarded) => {
        if (
          !Predicate.isTagged(forwarded, "Hint") &&
          !Predicate.isTagged(forwarded, "PositionHint") &&
          !Predicate.isTagged(forwarded, "ToggleBuffs")
        )
          editorRequest++;
        rosters?.handle(forwarded);
      },
    );
  }

  async function loadBootstrap(initial = false): Promise<void> {
    const revision = privateRevision;
    let embedded: typeof eventBootstrapSchema.Type | null = null;

    if (initial) {
      const marker = app.querySelector("[data-events-bootstrap]");
      const text = marker?.textContent ?? "";

      marker?.remove();

      try {
        embedded = eventInitialData(text);
      } catch (cause) {
        clearPrivateData();
        throw cause;
      }
    }

    const bootstrap =
      embedded ??
      (initial || get().session === null ? await transport.connect() : null) ??
      (await request(eventOperations.bootstrap));

    if (revision !== privateRevision) throw new DOMException(EVENT_SESSION_ENDED, "AbortError");

    const previous = get().session;

    if (previous !== null && previous.memberId !== bootstrap.session.memberId) {
      clearPrivateData();

      if (transport.surface === "activity") throw new Error("The Discord account changed. Connect again.");
    }

    const { session, google } = bootstrap;

    if (!google?.connected) {
      googleStatusTicket++;
      googleListTicket++;
      googleLoaded = false;
    }

    patch({
      session,
      google,
      access: "ready",
      calendars: google?.connected ? get().calendars : [],
      calendarsLoading: false,
    });
    cancellationAttempt.checkMember(session.memberId);
    publicationAttempt.checkMember(session.memberId);

    if (!session.canManage) publicationAttempt.clear();
    mergeEvents(bootstrap.events);
    pages.set("upcoming", {
      ids: new Set(bootstrap.events.map((event) => event.id)),
      nextCursor: bootstrap.nextCursor,
      count: 1,
    });

    rosters?.setAccess(session.canManageRosters === true);
    drawSchedule();
  }

  async function loadSession(initial = false): Promise<void> {
    await loadBootstrap(initial);

    const { session, google } = get();

    const rosterLaunch =
      session?.canManageRosters && (session.openRosters || new URL(location.href).searchParams.get("roster") === "1");

    const board = rosterLaunch ? openRosters() : null;
    const calendarResult = new URL(location.href).searchParams.get("google");

    let googleReady = true;

    if (transport.surface === "website") {
      if (google === null) {
        googleReady = false;
        say("googleNotice", GOOGLE_CHECK_FAILED, true);
      } else if (calendarResult === "connected" && google.connected) {
        try {
          await loadGoogle(google);
        } catch (cause) {
          googleReady = false;

          if (!get().session) throw cause;
          say("googleNotice", googleError(cause), true);
        }
      }
    }

    say("notice", "");

    if (calendarResult === "connected" && googleReady && get().google?.connected) say("googleNotice", "Google Calendar connected.");

    if (calendarResult === "error") say("googleNotice", "Google Calendar could not connect. Try again.", true);

    if (calendarResult === "connected" || calendarResult === "error" || !googleReady) patch({ settings: true });

    if (board) return board;
    const eventId = new URL(location.href).searchParams.get("event") ?? new URLSearchParams(location.hash.slice(1)).get("event");

    if (eventId !== null)
      openEvent(
        get().events.find((event) => event.id === eventId) ??
          (await request(eventOperations.read(eventId))),
      );
  }

  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    layoutObserver.observe(app, { attributes: true, attributeFilter: ["data-layout"] });
    watchViewport();
    clearPrivateData();

    if (transport.surface === "activity") {
      patch({ access: "expired" });
      say("notice", SESSION_ENDED, true);

      return;
    }

    patch({ access: "loading", notice: { message: "Loading runs.", failed: false } });
    void act(loadSession);
  }, { signal: lifecycleSignal });
  window.addEventListener("focus", () => {
    if (Date.now() - lastFocusRefresh < 1000) return;
    lastFocusRefresh = Date.now();
    void refreshSchedule();
  }, { signal: lifecycleSignal });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopDetailRefresh();
    else void refreshSchedule();
  }, { signal: lifecycleSignal });
  transport.onDisconnect(() => {
    clearPrivateData();
    patch({ access: "expired" });
    say("notice", SESSION_ENDED, true);
  });

  let previousLayout: string | undefined;

  function syncLayout() {
    const layout = app.dataset["layout"] ?? "focused";

    if (layout === previousLayout) return;
    previousLayout = layout;
    patch({ browse: !initial.activity || layout === "focused" });
  }

  const viewport = window.visualViewport;
  let viewportFrame = 0;

  function syncViewport(): void {
    viewportFrame = 0;
    const height = viewport?.height ?? window.innerHeight;
    const shrank = height < get().height;
    patch({ height, top: viewport?.offsetTop ?? 0 });
    const focused = document.activeElement;

    if (!shrank || !get().editor || !(focused instanceof HTMLElement) || !focused.closest("[data-event-form]")) return;
    const name = focused.getAttribute("name");

    if (name) views.scroll(name === "startPeriod" ? name + get().editor?.startPeriod : name);
    else if (focused.dataset["date"]) views.scroll("date-" + focused.dataset["date"]);
    else if (focused.hasAttribute("data-date-toggle")) views.scroll("date-toggle");
  }

  function queueViewport(): void {
    if (viewportFrame === 0) viewportFrame = requestAnimationFrame(syncViewport);
  }

  function watchViewport(): void {
    viewport?.addEventListener("resize", queueViewport);
    viewport?.addEventListener("scroll", queueViewport);
    window.addEventListener("resize", queueViewport);
    syncViewport();
  }

  function stopViewport(): void {
    cancelAnimationFrame(viewportFrame);
    viewportFrame = 0;
    viewport?.removeEventListener("resize", queueViewport);
    viewport?.removeEventListener("scroll", queueViewport);
    window.removeEventListener("resize", queueViewport);
  }

  const layoutObserver = new MutationObserver(syncLayout);

  layoutObserver.observe(app, { attributes: true, attributeFilter: ["data-layout"] });
  syncLayout();
  watchViewport();

  window.addEventListener("pagehide", (event) => {
    layoutObserver.disconnect();
    stopViewport();
    clearPrivateData("pagehide");

    if (!event.persisted) {
      listeners.abort();
      views.dispose();
    }
  }, { signal: lifecycleSignal });
  void act(() => loadSession(true));
}
