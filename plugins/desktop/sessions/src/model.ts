// The client model of sessions: the list, the current place, and the content of the current session folded
// from notifications. No React, no Cordis.

import type {
  ItemId,
  MethodName,
  ParamsOf,
  PayloadOf,
  ProjectId,
  ResultOf,
  SessionId,
  TurnId,
} from "@sokami/contracts";
import type { ForkCut, Item, SessionContent, SessionSummary } from "@sokami/host-sessions/protocol";
import { businessCode, CONNECTION_CLOSED, toRpcError } from "@sokami/rpc";
import { createStore, type Source, type Store } from "@sokami/store";
import type { CurrentState, ListState, SessionView, Target, TurnView } from "./types.ts";

/** How many sessions' content is kept in memory, the current one included. */
export const VIEW_CACHE_SIZE = 8;

export interface SessionsModelOptions {
  /** `ctx.host.request`. */
  request<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  projects: {
    /** `ctx.projects.status`. */
    status(): "loading" | "ready" | "error";
    /** Whether the project mirror lists the project now. */
    registered(id: ProjectId): boolean;
  };
  settings: {
    /** `ctx.settings.status`. */
    status(): "loading" | "ready" | "failed";
    /** The saved `view.sessions.lastOpened`; `undefined` while it is not known. */
    lastOpened(): SessionId | null | undefined;
    saveLastOpened(value: SessionId | null): Promise<void>;
  };
  /** Schedules the notification of item changes: once per frame in the application. */
  frame(flush: () => void): void;
  logWarn(message: string, fields: Record<string, unknown>): void;
}

/** The model behind `ctx.sessions`, plus the entries the plugin wires notifications and other services to. */
export interface SessionsModel {
  readonly listSource: Source<readonly SessionSummary[]>;
  readonly listStateSource: Source<ListState>;
  readonly currentSource: Source<CurrentState>;
  /** One item of one session; the same source for the same pair. */
  itemSource(sessionId: SessionId, id: ItemId): Source<Item | undefined>;
  list(): readonly SessionSummary[];
  listByProject(projectId: ProjectId | null): readonly SessionSummary[];
  get(id: SessionId): SessionSummary | undefined;
  hasUnread(id: SessionId): boolean;
  getItem(sessionId: SessionId, id: ItemId): Item | undefined;
  /** Reads the list. Catches its own failure: the promise never rejects. */
  reload(): Promise<void>;
  open(sessionId: SessionId): void;
  openNew(projectId: ProjectId | null): void;
  resubscribe(): void;
  rename(id: SessionId, title: string): Promise<void>;
  remove(id: SessionId): Promise<void>;
  /** Resolves with the id of the new session, which is in the list by then. The place does not change. */
  fork(id: SessionId, turnId: TurnId, cut: ForkCut): Promise<SessionId>;
  /** The connection is up, for the first time or again: reads the list and subscribes anew. */
  connected(): Promise<void>;
  /** The settings arrived or failed: the last opened session may be restorable now. */
  settingsChanged(): void;
  /**
   * The project list changed: the sessions of a project that left it leave the project, and a "new session"
   * place of a project that is gone loses its project.
   */
  projectsChanged(): void;
  /** Ends the subscription of the current session, when the plugin unloads. */
  dispose(): void;
  applySessionUpdated(payload: PayloadOf<"session/updated">): void;
  applySessionRemoved(payload: PayloadOf<"session/removed">): void;
  applyTurnStarted(payload: PayloadOf<"turn/started">): void;
  applyItemStarted(payload: PayloadOf<"item/started">): void;
  applyItemDelta(payload: PayloadOf<"item/delta">): void;
  applyItemCompleted(payload: PayloadOf<"item/completed">): void;
  applyTurnCompleted(payload: PayloadOf<"turn/completed">): void;
  applyCompactionUpdated(payload: PayloadOf<"session/compactionUpdated">): void;
  applyMarkersUpdated(payload: PayloadOf<"session/markersUpdated">): void;
}

function sameSummary(a: SessionSummary, b: SessionSummary): boolean {
  return (
    a.id === b.id &&
    a.projectId === b.projectId &&
    a.removedProject?.id === b.removedProject?.id &&
    a.removedProject?.name === b.removedProject?.name &&
    a.removedProject?.path === b.removedProject?.path &&
    a.title === b.title &&
    a.modelId === b.modelId &&
    a.protocol === b.protocol &&
    a.reasoning === b.reasoning &&
    a.createdAt === b.createdAt &&
    a.lastActivityAt === b.lastActivityAt &&
    a.lastTurn?.id === b.lastTurn?.id &&
    a.lastTurn?.status === b.lastTurn?.status &&
    a.lastTurn?.interruptReason === b.lastTurn?.interruptReason
  );
}

// Most recent activity first; ids sort by creation, so the newer session wins a tie.
function byActivity(a: SessionSummary, b: SessionSummary): number {
  return b.lastActivityAt - a.lastActivityAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

function sameTarget(a: Target | null, b: Target): boolean {
  if (a === null || a.kind !== b.kind) return false;
  return a.kind === "session"
    ? b.kind === "session" && a.sessionId === b.sessionId
    : b.kind === "new" && a.projectId === b.projectId;
}

/** The turns of a subscription response as the view holds them. */
export function toTurnViews(content: SessionContent): TurnView[] {
  const retried = new Set(content.turns.flatMap(({ turn }) => (turn.retryOf === undefined ? [] : [turn.retryOf])));
  return content.turns.map(({ turn, items }) => ({
    ...turn,
    superseded: retried.has(turn.id),
    itemIds: items.map((item) => item.id),
  }));
}

/** `item` with one stream delta folded in. An item that takes no deltas comes back as it is. */
export function foldDelta(item: Item, delta: PayloadOf<"item/delta">["delta"]): Item {
  if (delta.type === "tool.delta") {
    if (item.type !== "toolCall") return item;
    const combined = `${item.outputPreview ?? ""}${delta.text}`;
    const trimmed = combined.length > 8192 ? combined.slice(combined.length - 8192) : combined;
    return { ...item, outputPreview: trimmed };
  }
  if (item.type !== "assistantMessage") return item;
  if (delta.type === "retrying") {
    return {
      ...item,
      retrying: {
        attempt: delta.attempt,
        maxAttempts: delta.maxAttempts,
        delayMs: delta.delayMs,
        retryAt: delta.retryAt,
        errorCode: delta.errorCode,
      },
    };
  }
  const blocks = [...item.blocks];
  if (delta.type === "block.end") {
    blocks[delta.index] = delta.block;
  } else if (delta.type === "toolcall.start") {
    blocks[delta.index] = { type: "toolCall", id: delta.id, name: delta.name, arguments: {} };
  } else if (delta.type === "toolcall.delta") {
    // Wait for `block.end` for parsed tool call arguments.
  } else {
    const type = delta.type === "text.delta" ? "text" : "thinking";
    const current = blocks[delta.index];
    const prevText = current !== undefined && current.type === type ? current.text : "";
    blocks[delta.index] = { type, text: prevText + delta.text };
  }
  const { retrying: _retrying, ...rest } = item;
  return { ...rest, blocks };
}

/** Creates an empty model: the list is loading and nothing is open. */
export function createSessionsModel(options: SessionsModelOptions): SessionsModel {
  const { request, projects, settings, logWarn } = options;
  const list = createStore<readonly SessionSummary[]>([]);
  const listState = createStore<ListState>({ status: "loading", error: null, unread: [] });
  const currentStore = createStore<CurrentState>({ current: null, view: null }, { notify: "microtask" });
  /** The items of the sessions whose content is held, by session: item ids are unique within one session only. */
  const items = new Map<SessionId, Map<ItemId, Store<Item | undefined>>>();
  /** The content of the sessions opened in this run, least recently opened first. */
  const views = new Map<SessionId, SessionView>();
  /** Counts list reads: only the result of the latest one is used. */
  let reads = 0;
  /** Counts subscriptions: a response of an earlier one is dropped. */
  let subscriptions = 0;
  /** The current session's subscription has answered: content notifications apply from then on. */
  let live = false;
  let restored = false;
  /** What `view.sessions.lastOpened` holds as far as this model knows; `undefined` before the restore. */
  let savedLastOpened: SessionId | null | undefined;
  /** The summaries the Host sent for the sessions that `resolve` keeps under a project it has removed. */
  const held = new Map<SessionId, SessionSummary>();

  /**
   * The summary as this client holds it. The Host resolves a session's project against its register; here it
   * is resolved against the mirror of that register. A removal reaches the two in separate notifications, the
   * session's first: while the mirror still lists the project, the session stays in it, so the session and
   * its project leave the tree in one render.
   */
  const resolve = (sent: SessionSummary): SessionSummary => {
    const removed = sent.removedProject;
    if (removed === null || !projects.registered(removed.id)) {
      held.delete(sent.id);
      return sent;
    }
    held.set(sent.id, sent);
    return { ...sent, projectId: removed.id, removedProject: null };
  };

  const itemStore = (sessionId: SessionId, id: ItemId): Store<Item | undefined> => {
    let stores = items.get(sessionId);
    if (stores === undefined) {
      stores = new Map();
      items.set(sessionId, stores);
    }
    let store = stores.get(id);
    if (store === undefined) {
      store = createStore<Item | undefined>(undefined, { notify: options.frame });
      stores.set(id, store);
    }
    return store;
  };

  const patchListState = (change: Partial<ListState>): void => {
    listState.update((state) => {
      const next = { ...state, ...change };
      return next.status === state.status && next.error === state.error && next.unread === state.unread ? state : next;
    });
  };

  const setUnread = (id: SessionId, unread: boolean): void => {
    const current = listState.getSnapshot().unread;
    if (current.includes(id) === unread) return;
    patchListState({ unread: unread ? [...current, id] : current.filter((other) => other !== id) });
  };

  const currentSessionId = (): SessionId | undefined => {
    const { current } = currentStore.getSnapshot();
    return current?.kind === "session" ? current.sessionId : undefined;
  };

  /** Replaces the view of the current session, in the cache and in the snapshot. */
  const setView = (view: SessionView): void => {
    views.set(view.sessionId, view);
    if (currentSessionId() === view.sessionId) currentStore.update((state) => ({ ...state, view }));
  };

  /** Lets go of a session's content: its view and its items, which read as gone to whoever still holds them. */
  const dropView = (id: SessionId): void => {
    views.delete(id);
    const stores = items.get(id);
    if (stores === undefined) return;
    items.delete(id);
    for (const store of stores.values()) store.set(undefined);
  };

  const saveCurrent = (target: Target): void => {
    const value = target.kind === "session" ? target.sessionId : null;
    if (value === savedLastOpened) return;
    savedLastOpened = value;
    settings.saveLastOpened(value).catch((error: unknown) => {
      const code = businessCode(error);
      // Not connected: the next change writes again.
      if (code === CONNECTION_CLOSED) return;
      logWarn("last opened session not saved", { code: code ?? String(error) });
    });
  };

  function unsubscribe(sessionId: SessionId): void {
    request("session/unsubscribe", { sessionId }).catch((error: unknown) => {
      // The subscription went with the connection.
      if (businessCode(error) === CONNECTION_CLOSED) return;
      logWarn("session unsubscribe failed", { sessionId, error });
    });
  }

  /** Leaves the current session, if there is one: its content stays in the cache. */
  function leave(): void {
    const sessionId = currentSessionId();
    if (sessionId === undefined) return;
    subscriptions += 1;
    live = false;
    // Sent whether or not the subscription has answered: requests are handled in the order they were sent.
    unsubscribe(sessionId);
  }

  function subscribe(sessionId: SessionId): void {
    subscriptions += 1;
    const subscription = subscriptions;
    live = false;
    const cached = views.get(sessionId);
    // Opened most recently: it moves to the end of the cache.
    views.delete(sessionId);
    const shown: SessionView =
      cached === undefined || cached.status !== "ready"
        ? { sessionId, status: "loading", error: null, seq: 0, turns: [], forkedFrom: null }
        : cached;
    views.set(sessionId, shown);
    for (const oldest of [...views.keys()].slice(0, Math.max(0, views.size - VIEW_CACHE_SIZE))) dropView(oldest);
    currentStore.update((state) => ({ ...state, view: shown }));
    request("session/subscribe", { sessionId }).then(
      (content) => {
        // The place was changed since: the unsubscribe sent then comes after this on the connection.
        if (subscription !== subscriptions) return;
        const before = views.get(sessionId);
        const turns = toTurnViews(content);
        const kept = new Set<ItemId>();
        for (const { items: turnItems } of content.turns) {
          for (const item of turnItems) {
            kept.add(item.id);
            itemStore(sessionId, item.id).set(item);
          }
        }
        const stores = items.get(sessionId);
        for (const turn of before?.turns ?? []) {
          for (const itemId of turn.itemIds) {
            if (kept.has(itemId)) continue;
            stores?.get(itemId)?.set(undefined);
            stores?.delete(itemId);
          }
        }
        live = true;
        setView({
          sessionId,
          status: "ready",
          error: null,
          seq: content.seq,
          turns,
          ...(content.compactions === undefined ? {} : { compactions: content.compactions }),
          ...(content.markers === undefined ? {} : { markers: content.markers }),
          forkedFrom: content.forkedFrom ?? null,
        });
      },
      (thrown: unknown) => {
        if (subscription !== subscriptions) return;
        const error = toRpcError(thrown);
        // The connection ended: the next handshake subscribes again, and what is shown stays.
        if (businessCode(error) === CONNECTION_CLOSED) return;
        const before = views.get(sessionId);
        setView({
          sessionId,
          status: "error",
          error,
          seq: before?.seq ?? 0,
          turns: before?.turns ?? [],
          ...(before?.compactions === undefined ? {} : { compactions: before.compactions }),
          ...(before?.markers === undefined ? {} : { markers: before.markers }),
          forkedFrom: before?.forkedFrom ?? null,
        });
      },
    );
  }

  function setCurrent(target: Target, save: boolean): void {
    // The view of a session follows at once, in subscribe().
    currentStore.set({ current: target, view: null });
    if (save && restored) saveCurrent(target);
  }

  function open(sessionId: SessionId): void {
    const target: Target = { kind: "session", sessionId };
    if (sameTarget(currentStore.getSnapshot().current, target)) return;
    leave();
    setCurrent(target, true);
    setUnread(sessionId, false);
    subscribe(sessionId);
  }

  function openNew(projectId: ProjectId | null, save = true): void {
    const target: Target = { kind: "new", projectId };
    if (sameTarget(currentStore.getSnapshot().current, target)) return;
    leave();
    setCurrent(target, save);
  }

  /** Forgets a session that no longer exists; the current place moves to "new session" in its project. */
  function forget(id: SessionId): void {
    const summary = list.getSnapshot().find((item) => item.id === id);
    if (summary !== undefined) list.update((current) => current.filter((item) => item.id !== id));
    held.delete(id);
    setUnread(id, false);
    if (currentSessionId() === id) {
      // No unsubscribe: the Host dropped the subscriptions with the session.
      subscriptions += 1;
      live = false;
      dropView(id);
      setCurrent({ kind: "new", projectId: summary?.projectId ?? null }, true);
      return;
    }
    dropView(id);
  }

  /** Puts a summary the Host sent into the list. */
  const upsert = (sent: SessionSummary): void => {
    const summary = resolve(sent);
    list.update((current) => {
      const index = current.findIndex((item) => item.id === summary.id);
      if (index === -1) return [...current, summary].sort(byActivity);
      const existing = current[index];
      if (existing !== undefined && sameSummary(existing, summary)) return current;
      const next = [...current];
      next[index] = summary;
      return next.sort(byActivity);
    });
  };

  const replaceAll = (sent: readonly SessionSummary[]): void => {
    const summaries = sent.map(resolve);
    const present = new Set(summaries.map((summary) => summary.id));
    for (const summary of list.getSnapshot()) if (!present.has(summary.id)) forget(summary.id);
    list.update((current) => {
      const known = new Map(current.map((item) => [item.id, item]));
      const next = summaries
        .map((summary) => {
          const existing = known.get(summary.id);
          return existing !== undefined && sameSummary(existing, summary) ? existing : summary;
        })
        .sort(byActivity);
      const unchanged = next.length === current.length && next.every((item, index) => item === current[index]);
      return unchanged ? current : next;
    });
  };

  /** Opens what was open last time, once the settings and the list are both there. */
  function restore(): void {
    if (restored) return;
    const status = listState.getSnapshot().status;
    if (status === "loading" || settings.status() === "loading") return;
    restored = true;
    const saved = settings.lastOpened();
    if (status === "error" || saved === undefined) {
      // The list or the record could not be read. The record stays as it is: the next start can still go
      // back to that session.
      savedLastOpened = null;
      openNew(null, false);
      return;
    }
    savedLastOpened = saved;
    if (saved !== null && list.getSnapshot().some((summary) => summary.id === saved)) open(saved);
    else openNew(null);
  }

  async function reload(): Promise<void> {
    reads += 1;
    const read = reads;
    if (listState.getSnapshot().status !== "ready") patchListState({ status: "loading", error: null });
    let sessions: SessionSummary[];
    try {
      ({ sessions } = await request("session/list", {}));
    } catch (thrown) {
      // An earlier read that arrives late is dropped, failed or not.
      if (read !== reads) return;
      const error = toRpcError(thrown);
      const code = businessCode(error);
      // The connection ended: the next handshake reads again.
      if (code === CONNECTION_CLOSED) return;
      if (listState.getSnapshot().status === "ready") {
        logWarn("session list reload failed", { code: code ?? error.message });
        return;
      }
      patchListState({ status: "error", error });
      restore();
      return;
    }
    if (read !== reads) return;
    replaceAll(sessions);
    patchListState({ status: "ready", error: null });
    restore();
  }

  /** The view a content notification applies to: that of the current session, once its subscription answered. */
  function liveView(sessionId: SessionId): SessionView | undefined {
    if (!live || currentSessionId() !== sessionId) return undefined;
    const view = views.get(sessionId);
    return view?.status === "ready" ? view : undefined;
  }

  /** Replaces one turn of the view; the other turns keep their objects. */
  function withTurn(view: SessionView, turnId: string, change: (turn: TurnView) => TurnView): readonly TurnView[] {
    return view.turns.map((turn) => (turn.id === turnId ? change(turn) : turn));
  }

  return {
    listSource: list,
    listStateSource: listState,
    currentSource: currentStore,
    itemSource: itemStore,
    list: () => list.getSnapshot(),
    listByProject: (projectId) => list.getSnapshot().filter((summary) => summary.projectId === projectId),
    get: (id) => list.getSnapshot().find((summary) => summary.id === id),
    hasUnread: (id) => listState.getSnapshot().unread.includes(id),
    getItem: (sessionId, id) => items.get(sessionId)?.get(id)?.getSnapshot(),
    reload,

    // Going somewhere before the restore is the user's choice: it stands, and the restore is not done any more.
    open(sessionId) {
      restored = true;
      open(sessionId);
    },
    openNew(projectId) {
      restored = true;
      openNew(projectId);
    },

    resubscribe() {
      const sessionId = currentSessionId();
      if (sessionId !== undefined) subscribe(sessionId);
    },

    async rename(id, title) {
      upsert((await request("session/rename", { sessionId: id, title })).session);
    },

    async remove(id) {
      await request("session/delete", { sessionId: id });
      forget(id);
    },

    async fork(id, turnId, cut) {
      const { session } = await request("session/fork", { sessionId: id, turnId, cut });
      upsert(session);
      return session.id;
    },

    async connected() {
      const reading = reload();
      const sessionId = currentSessionId();
      // Subscriptions are kept per connection: whatever was cached may have missed something.
      for (const cached of [...views.keys()]) if (cached !== sessionId) dropView(cached);
      if (sessionId !== undefined) subscribe(sessionId);
      await reading;
    },

    settingsChanged: restore,

    projectsChanged() {
      // Resolved again: a session whose project left the mirror becomes what the Host sent.
      for (const sent of [...held.values()]) upsert(sent);
      const { current } = currentStore.getSnapshot();
      if (current?.kind !== "new" || current.projectId === null) return;
      if (projects.status() !== "ready" || projects.registered(current.projectId)) return;
      setCurrent({ kind: "new", projectId: null }, true);
    },

    dispose: leave,

    applySessionUpdated({ session }) {
      const before = list.getSnapshot().find((item) => item.id === session.id);
      upsert(session);
      if (
        currentSessionId() !== session.id &&
        before?.lastTurn?.status === "running" &&
        session.lastTurn?.status === "completed"
      ) {
        setUnread(session.id, true);
      }
    },

    applySessionRemoved: ({ sessionId }) => forget(sessionId),

    applyTurnStarted({ sessionId, seq, turn }) {
      const view = liveView(sessionId);
      if (view === undefined) return;
      const turns = view.turns.map((existing) =>
        existing.id === turn.retryOf && !existing.superseded ? { ...existing, superseded: true } : existing,
      );
      setView({ ...view, seq, turns: [...turns, { ...turn, superseded: false, itemIds: [] }] });
    },

    applyItemStarted({ sessionId, seq, turnId, item }) {
      const view = liveView(sessionId);
      if (view === undefined) return;
      itemStore(sessionId, item.id).set(item);
      const turns = withTurn(view, turnId, (turn) =>
        turn.itemIds.includes(item.id) ? turn : { ...turn, itemIds: [...turn.itemIds, item.id] },
      );
      setView({ ...view, seq, turns });
    },

    applyItemDelta({ sessionId, itemId, delta }) {
      if (liveView(sessionId) === undefined) return;
      const store = items.get(sessionId)?.get(itemId);
      const item = store?.getSnapshot();
      if (store === undefined || item === undefined) return;
      store.set(foldDelta(item, delta));
    },

    applyItemCompleted({ sessionId, seq, item }) {
      const view = liveView(sessionId);
      if (view === undefined) return;
      itemStore(sessionId, item.id).set(item);
      setView({ ...view, seq });
    },

    applyTurnCompleted({ sessionId, seq, turn }) {
      const view = liveView(sessionId);
      if (view === undefined) return;
      let completedLastItemId: ItemId | null = null;
      const turns = withTurn(view, turn.id, (existing) => {
        completedLastItemId = existing.itemIds.at(-1) ?? null;
        return {
          ...turn,
          superseded: existing.superseded,
          itemIds: existing.itemIds,
        };
      });
      // Mirror Host `foldMarkers` normalization so trailing mid-turn markers with no subsequent items
      // immediately settle to `afterItemId: null` without waiting for another switch or resubscribe.
      const markers =
        view.markers === undefined || completedLastItemId === null
          ? view.markers
          : view.markers.map((marker) =>
              marker.turnId === turn.id && marker.afterItemId === completedLastItemId
                ? { ...marker, afterItemId: null }
                : marker,
            );
      setView({ ...view, seq, turns, ...(markers === undefined ? {} : { markers }) });
    },

    applyCompactionUpdated({ sessionId, compaction }) {
      const view = liveView(sessionId);
      if (view === undefined) return;
      const prev = view.compactions ?? [];
      const idx = prev.findIndex((c) => c.id === compaction.id);
      const next = idx === -1 ? [...prev, compaction] : prev.map((c, i) => (i === idx ? compaction : c));
      setView({ ...view, seq: Math.max(view.seq, compaction.afterSeq), compactions: next });
    },

    applyMarkersUpdated({ sessionId, seq, markers }) {
      const view = liveView(sessionId);
      if (view === undefined) return;
      const { markers: _prev, ...rest } = view;
      setView({
        ...rest,
        seq: Math.max(view.seq, seq),
        ...(markers.length > 0 ? { markers } : {}),
      });
    },
  };
}
