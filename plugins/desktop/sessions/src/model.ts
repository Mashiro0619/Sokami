// The client model of sessions: list, dual-pane split view, overview mode, and ref-counted concurrent
// subscriptions folded from Host notifications. No React, no Cordis.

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
import type {
  ForkCut,
  Item,
  SessionContent,
  SessionDeletionChoice,
  SessionSummary,
  SessionTodoItem,
  SessionTodoState,
} from "@sokami/host-sessions/protocol";
import { businessCode, CONNECTION_CLOSED, toRpcError } from "@sokami/rpc";
import { createStore, type Source, type Store } from "@sokami/store";
import { mergeChangedTurns, mergeMarkers, prependTurns, readDeferredItem } from "./history.ts";
import { createReplyTiming } from "./reply-timing.ts";
import type {
  CurrentState,
  HistoryAction,
  ListState,
  PaneId,
  PaneState,
  PanesState,
  ReadingHistory,
  SessionMetaPatch,
  SessionView,
  Target,
  TurnView,
  WorkbenchViewMode,
} from "./types.ts";

/** How many sessions' content is kept in memory, currently subscribed ones included. */
export const VIEW_CACHE_SIZE = 8;

export interface SessionsModelOptions {
  prepareRemoval?(id: SessionId): Promise<boolean>;
  /** `ctx.host.request`. */
  request<M extends MethodName>(
    method: M,
    params: ParamsOf<M>,
    options?: { signal?: AbortSignal },
  ): Promise<ResultOf<M>>;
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
  /** Optional predicate returning true when the workbench (not Settings) is the active top-level view. */
  isInWorkbench?(): boolean;
  canTimeReplies?(): boolean;
  /** Schedules the notification of item changes: once per frame in the application. */
  frame(flush: () => void): void;
  logWarn(message: string, fields: Record<string, unknown>): void;
}

/** The model behind `ctx.sessions`, plus the entries the plugin wires notifications and other services to. */
export interface SessionsModel {
  readonly replyTiming: ReturnType<typeof createReplyTiming>;
  readonly listSource: Source<readonly SessionSummary[]>;
  readonly listStateSource: Source<ListState>;
  readonly currentSource: Source<CurrentState>;
  readonly panesSource: Source<PanesState>;
  readonly viewModeSource: Source<WorkbenchViewMode>;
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
  /** Replaces the primary pane with a "new session" place without switching `viewMode` out of overview. */
  replacePrimaryWithNew(projectId: ProjectId | null): void;
  markRead(sessionId: SessionId): void;
  markAllRead(): void;
  openInSplit(sessionId: SessionId): void;
  closeSplit(): void;
  focusPane(pane: PaneId): void;
  setViewMode(mode: WorkbenchViewMode): void;
  setAsideSession(sessionId: SessionId | null): void;
  registerSubagentViewer(openSubagent: (sessionId: SessionId, rootSessionId: SessionId) => void): () => void;
  isSessionVisible(sessionId: SessionId): boolean;
  resubscribe(sessionId?: SessionId): void;
  readOlder(sessionId: SessionId): void;
  readWindow(sessionId: SessionId, target: HistoryAction): void;
  readItem(sessionId: SessionId, turnId: TurnId, itemId: ItemId): Promise<void>;
  followOwnTurn(sessionId: SessionId, turnId: TurnId): void;
  rename(id: SessionId, title: string): Promise<void>;
  remove(id: SessionId, workspace?: SessionDeletionChoice): Promise<boolean>;
  updateMeta(id: SessionId, patch: SessionMetaPatch): Promise<void>;
  exportMarkdown(id: SessionId, includeToolOutputs?: boolean): Promise<{ markdown: string; suggestedFilename: string }>;
  /** Resolves with the id of the new session, which is in the list by then. The place does not change. */
  fork(id: SessionId, turnId: TurnId, cut: ForkCut, workspace?: "project" | SessionId): Promise<SessionId>;
  /** The connection is up, for the first time or again: reads the list and subscribes anew. */
  connected(): Promise<void>;
  /** The settings arrived or failed: the last opened session may be restorable now. */
  settingsChanged(): void;
  /** The project list changed. */
  projectsChanged(): void;
  /** Ends every live subscription when the plugin unloads. */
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
  applyStatsUpdated(payload: PayloadOf<"session/statsUpdated">): void;
  applySessionRewound(payload: PayloadOf<"session/rewound">): void;
}

function extractTodosFromItem(item: Item, turnId: TurnId): SessionTodoState | null | undefined {
  if (item.type === "planProposal" && item.status === "approved_clear") {
    return null;
  }
  if (
    item.type !== "toolCall" ||
    item.toolName !== "todo_write" ||
    item.status !== "completed" ||
    item.isError === true
  ) {
    return undefined;
  }
  const raw = item.details?.todos;
  if (!Array.isArray(raw)) return undefined;
  const todos: SessionTodoItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.content !== "string") return undefined;
    const content = obj.content.trim();
    if (content === "") return undefined;
    const status = obj.status;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") return undefined;
    todos.push({ content, status });
  }
  if (todos.length === 0) return null;
  const explanation =
    typeof item.details?.explanation === "string" && item.details.explanation.trim() !== ""
      ? item.details.explanation.trim()
      : undefined;
  return {
    todos,
    ...(explanation === undefined ? {} : { explanation }),
    updatedAt: item.completedAt ?? item.startedAt,
    turnId,
    callId: item.callId,
  };
}

function sameTags(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((tag, idx) => tag === right[idx]);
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
    a.lastTurn?.interruptReason === b.lastTurn?.interruptReason &&
    a.parentSessionId === b.parentSessionId &&
    a.kind === b.kind &&
    a.agentRole === b.agentRole &&
    a.delegationDepth === b.delegationDepth &&
    a.worktree?.id === b.worktree?.id &&
    a.worktree?.path === b.worktree?.path &&
    a.worktree?.branch === b.worktree?.branch &&
    a.worktree?.baseBranch === b.worktree?.baseBranch &&
    a.archivedAt === b.archivedAt &&
    a.pinned === b.pinned &&
    a.executor?.kind === b.executor?.kind &&
    a.executor?.id === b.executor?.id &&
    a.executor?.name === b.executor?.name &&
    sameTags(a.tags, b.tags)
  );
}

// Most recent activity first; ids sort by creation, so the newer session wins a tie.
function byActivity(a: SessionSummary, b: SessionSummary): number {
  return b.lastActivityAt - a.lastActivityAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

function sameHistoryMetadata(view: SessionView, content: SessionContent): boolean {
  const values = (snapshot: SessionView | SessionContent) => [
    snapshot.stats,
    snapshot.todos,
    snapshot.forkedFrom,
    content.timelineUnchanged ? undefined : snapshot.compactions,
    content.timelineUnchanged ? undefined : snapshot.markers,
  ];
  return JSON.stringify(values(view)) === JSON.stringify(values(content));
}

function sameTarget(a: Target | null, b: Target): boolean {
  if (a === null || a.kind !== b.kind) return false;
  return a.kind === "session"
    ? b.kind === "session" && a.sessionId === b.sessionId
    : b.kind === "new" && a.projectId === b.projectId;
}

function sessionIdOf(target: Target | null): SessionId | undefined {
  return target?.kind === "session" ? target.sessionId : undefined;
}

/** Walks up `parentSessionId` with cycle protection to find the highest existing ancestor of a subagent. */
function findRootAncestor(start: SessionSummary, all: readonly SessionSummary[]): SessionSummary | undefined {
  const byId = new Map<SessionId, SessionSummary>();
  for (const item of all) byId.set(item.id, item);
  const visited = new Set<SessionId>([start.id]);
  let cursor: SessionSummary = start;
  while (cursor.parentSessionId !== undefined && !visited.has(cursor.parentSessionId)) {
    const parent = byId.get(cursor.parentSessionId);
    if (parent === undefined) break;
    visited.add(parent.id);
    cursor = parent;
  }
  return cursor.id === start.id ? undefined : cursor;
}

/** The turns of a subscription response as the view holds them. */
export function toTurnViews(content: SessionContent): TurnView[] {
  const retried = new Set(content.turns.flatMap(({ turn }) => (turn.retryOf === undefined ? [] : [turn.retryOf])));
  return content.turns.map(({ turn, items, partialStart, partialEnd }) => ({
    ...turn,
    superseded: retried.has(turn.id),
    itemIds: items.map((item) => item.id),
    ...(partialStart && { partialStart }),
    ...(partialEnd && { partialEnd }),
  }));
}

function trimDeltaTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) {
    start += 1;
  }
  return text.slice(start);
}

/** `item` with one stream delta folded in. An item that takes no deltas comes back as it is. */
export function foldDelta(item: Item, delta: PayloadOf<"item/delta">["delta"]): Item {
  if (delta.type === "executor.text") {
    if (item.type !== "executorMessage") return item;
    return { ...item, text: item.text + delta.text };
  }
  if (delta.type === "executor.thinking") {
    if (item.type !== "executorMessage") return item;
    return { ...item, thinking: (item.thinking ?? "") + delta.text };
  }
  if (delta.type === "executor.activity") {
    if (item.type !== "executorActivity") return item;
    const nextOutput =
      delta.output !== undefined
        ? trimDeltaTailSafe(delta.output, 8_000)
        : delta.appendOutput !== undefined
          ? trimDeltaTailSafe(`${item.output ?? ""}${delta.appendOutput}`, 8_000)
          : item.output;
    return {
      ...item,
      ...(delta.title === undefined ? {} : { title: delta.title }),
      ...(delta.detail === undefined ? {} : { detail: delta.detail }),
      ...(nextOutput === undefined ? {} : { output: nextOutput }),
      ...(delta.diffs === undefined ? {} : { diffs: delta.diffs }),
      ...(delta.status === undefined ? {} : { status: delta.status }),
    };
  }
  if (delta.type === "tool.delta") {
    if (item.type !== "toolCall") return item;
    const combined = `${item.outputPreview ?? ""}${delta.text}`;
    const trimmed = combined.length > 8192 ? combined.slice(combined.length - 8192) : combined;
    return { ...item, outputPreview: trimmed };
  }
  if (delta.type === "tool.phase") {
    if (item.type !== "toolCall") return item;
    if (delta.phase === null) {
      if (item.phase === undefined) return item;
      const { phase: _dropped, ...rest } = item;
      return rest;
    }
    if (item.phase === delta.phase) return item;
    return { ...item, phase: delta.phase };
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

interface LiveSubscription {
  reading?: AbortController;
  pendingRead?: HistoryAction;
  refs: number;
  generation: number;
  live: boolean;
  buffer: { seq: number; cursor: number | undefined; alwaysReplay?: boolean; apply(): void }[] | null;
  cursor: number;
}

/** Creates an empty model: the list is loading and nothing is open. */
export function createSessionsModel(options: SessionsModelOptions): SessionsModel {
  const { request, projects, settings, logWarn } = options;
  const list = createStore<readonly SessionSummary[]>([]);
  const listState = createStore<ListState>({ status: "loading", error: null, unread: [] });
  const currentStore = createStore<CurrentState>({ current: null, view: null }, { notify: "microtask" });
  const panesStore = createStore<PanesState>(
    { primary: { target: null, view: null }, secondary: null, activePane: "primary", aside: null },
    { notify: "microtask" },
  );
  const viewModeStore = createStore<WorkbenchViewMode>("chat");

  /** The items of the sessions whose content is held, by session: item ids are unique within one session only. */
  const items = new Map<SessionId, Map<ItemId, Store<Item | undefined>>>();
  /** The content of the sessions opened in this run, least recently opened first. */
  const views = new Map<SessionId, SessionView>();
  /** Ref-counted live Host subscriptions so split panes and aside panel stream sessions concurrently. */
  const liveSubs = new Map<SessionId, LiveSubscription>();
  let subagentViewer: ((sessionId: SessionId, rootSessionId: SessionId) => void) | null = null;

  let reads = 0;
  let subSeq = 0;
  let restored = false;
  let savedLastOpened: SessionId | null | undefined;
  const held = new Map<SessionId, SessionSummary>();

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

  const viewForTarget = (target: Target | null): SessionView | null => {
    const sid = sessionIdOf(target);
    return sid === undefined ? null : (views.get(sid) ?? null);
  };

  const syncStores = (nextPanes: PanesState): void => {
    const primary: PaneState = { target: nextPanes.primary.target, view: viewForTarget(nextPanes.primary.target) };
    const secondary: PaneState | null =
      nextPanes.secondary === null
        ? null
        : { target: nextPanes.secondary.target, view: viewForTarget(nextPanes.secondary.target) };
    const aside: PaneState | null =
      nextPanes.aside === null ? null : { target: nextPanes.aside.target, view: viewForTarget(nextPanes.aside.target) };
    const activePane: PaneId = secondary === null ? "primary" : nextPanes.activePane;
    const resolvedPanes: PanesState = { primary, secondary, activePane, aside };
    panesStore.set(resolvedPanes);
    const active = activePane === "secondary" && secondary !== null ? secondary : primary;
    const prevCurrent = currentStore.getSnapshot();
    if (prevCurrent.current !== active.target || prevCurrent.view !== active.view) {
      currentStore.set({ current: active.target, view: active.view });
    }
  };

  const activeSessionId = (): SessionId | undefined => sessionIdOf(currentStore.getSnapshot().current);

  const isSessionVisible = (sessionId: SessionId): boolean => {
    if (options.isInWorkbench !== undefined && !options.isInWorkbench()) return false;
    if (viewModeStore.getSnapshot() !== "chat") return false;
    const panes = panesStore.getSnapshot();
    return (
      sessionIdOf(panes.primary.target) === sessionId ||
      sessionIdOf(panes.secondary?.target ?? null) === sessionId ||
      sessionIdOf(panes.aside?.target ?? null) === sessionId
    );
  };

  const setView = (view: SessionView): void => {
    views.set(view.sessionId, view);
    const panes = panesStore.getSnapshot();
    const touchesPrimary = sessionIdOf(panes.primary.target) === view.sessionId;
    const touchesSecondary = sessionIdOf(panes.secondary?.target ?? null) === view.sessionId;
    const touchesAside = sessionIdOf(panes.aside?.target ?? null) === view.sessionId;
    if (touchesPrimary || touchesSecondary || touchesAside) {
      syncStores(panes);
    }
  };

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
      if (code === CONNECTION_CLOSED) return;
      logWarn("last opened session not saved", { code: code ?? String(error) });
    });
  };

  function sendUnsubscribe(sessionId: SessionId): void {
    request("session/unsubscribe", { sessionId }).catch((error: unknown) => {
      if (businessCode(error) === CONNECTION_CLOSED) return;
      logWarn("session unsubscribe failed", { sessionId, error });
    });
  }

  function evictOldViews(): void {
    for (const oldest of [...views.keys()]) {
      if (views.size <= VIEW_CACHE_SIZE) break;
      if (liveSubs.has(oldest)) continue;
      dropView(oldest);
    }
  }

  function runSubscribeRequest(sessionId: SessionId, entry: LiveSubscription, fresh = false): void {
    const generation = ++subSeq;
    entry.generation = generation;
    entry.live = false;

    const previous = views.get(sessionId);
    const cached = previous ? cancelReading(previous, entry, fresh) : undefined;
    views.delete(sessionId);
    const shown: SessionView =
      cached === undefined || cached.status !== "ready"
        ? { sessionId, status: "loading", error: null, seq: 0, turns: [], stats: null, forkedFrom: null }
        : cached;
    views.set(sessionId, shown);
    evictOldViews();
    if (shown !== previous) syncStores(panesStore.getSnapshot());

    const incremental = !fresh && cached?.status === "ready" && cached.seq > 0;
    entry.buffer = [];
    request("session/subscribe", { sessionId, ...(incremental ? { afterSeq: cached.seq } : {}) }).then(
      (content) => {
        if (liveSubs.get(sessionId) !== entry || entry.generation !== generation) return;
        const before = views.get(sessionId);
        if (!entry.buffer || (incremental && content.seq < cached.seq)) {
          runSubscribeRequest(sessionId, entry, true);
          return;
        }
        const incoming = toTurnViews(content);
        const current = incremental ? before : undefined;
        const timeline = content.timelineUnchanged && current ? current : content;
        const turns = current ? mergeChangedTurns(current.turns, incoming) : incoming;
        const kept = new Set<ItemId>();
        for (const { items: turnItems } of content.turns) {
          for (const item of turnItems) {
            kept.add(item.id);
            itemStore(sessionId, item.id).set(item);
          }
        }
        const stores = items.get(sessionId);
        const changed = current ? new Set(incoming.map((turn) => turn.id)) : null;
        if (!changed || changed.size > 0) {
          for (const turn of before?.turns ?? []) {
            if (changed && !changed.has(turn.id)) continue;
            for (const id of turn.itemIds) {
              if (kept.has(id)) continue;
              stores?.get(id)?.set(undefined);
              stores?.delete(id);
            }
          }
        }
        const olderCursor = current ? current.olderCursor : content.olderCursor;
        const turnOffset = current ? current.turnOffset : content.turnOffset;
        const buffered = entry.buffer;
        entry.buffer = [];
        entry.live = true;
        entry.cursor = content.subscriptionCursor ?? 0;
        // A live turn can be replaced without advancing the event sequence. Only reuse
        // an empty delta when the bounded response metadata also agrees with the mirror.
        const unchanged =
          current &&
          current.seq === content.seq &&
          content.turns.length === 0 &&
          !current.loadingOlder &&
          !current.olderError &&
          sameHistoryMetadata(current, content);
        if (!unchanged)
          setView({
            sessionId,
            status: "ready",
            error: null,
            seq: content.seq,
            turns,
            ...(current?.reading ? { reading: current.reading } : {}),
            ...(before?.readingRequest?.error && before.readingRequest.target !== "newer"
              ? { readingRequest: before.readingRequest }
              : {}),
            ...(olderCursor ? { olderCursor } : {}),
            ...(turnOffset ? { turnOffset } : {}),
            ...(before?.ownTurnId ? { ownTurnId: before.ownTurnId } : {}),
            ...(before?.windowFirstTextMs ? { windowFirstTextMs: before.windowFirstTextMs } : {}),
            ...(timeline.compactions === undefined ? {} : { compactions: timeline.compactions }),
            ...(timeline.markers === undefined ? {} : { markers: timeline.markers }),
            ...(content.todos === undefined ? {} : { todos: content.todos }),
            stats: content.stats ?? null,
            forkedFrom: content.forkedFrom ?? null,
          });
        for (const update of buffered) {
          if (entry.generation !== generation) break;
          if (
            update.alwaysReplay === true ||
            (update.cursor !== undefined ? update.cursor > entry.cursor : update.seq > content.seq)
          )
            update.apply();
        }
        if (entry.generation === generation && entry.pendingRead) {
          const target = entry.pendingRead;
          delete entry.pendingRead;
          readWindow(sessionId, target);
        }
      },
      (thrown: unknown) => {
        if (liveSubs.get(sessionId) !== entry || entry.generation !== generation) return;
        const error = toRpcError(thrown);
        if (businessCode(error) === CONNECTION_CLOSED) return;
        if (incremental && businessCode(error) === "session.history_stale") {
          runSubscribeRequest(sessionId, entry, true);
          return;
        }
        const before = views.get(sessionId);
        setView({
          ...shown,
          ...before,
          status: "error",
          error,
        });
      },
    );
  }

  function discardReading(view: SessionView): SessionView {
    if (!view.reading && !view.readingRequest) return view;
    const { reading, readingRequest: _request, ...tail } = view;
    if (reading) {
      const retained = new Set(view.turns.flatMap((turn) => turn.itemIds));
      const stores = items.get(view.sessionId);
      for (const turn of reading.turns) {
        for (const id of turn.itemIds) {
          if (retained.has(id)) continue;
          stores?.get(id)?.set(undefined);
          stores?.delete(id);
        }
      }
    }
    return tail;
  }

  /** Never let a response from an older connection, anchor or discarded view change the visible range. */
  function cancelReading(view: SessionView, entry: LiveSubscription, discard = false): SessionView {
    entry.reading?.abort();
    delete entry.reading;
    const failed =
      view.readingRequest?.error && view.readingRequest.target !== "newer" ? view.readingRequest : undefined;
    if (discard) {
      const tail = discardReading(view);
      return failed ? { ...tail, readingRequest: failed } : tail;
    }
    if (!view.readingRequest && !view.reading?.loadingOlder) return view;
    const { readingRequest: _pending, ...rest } = view;
    if (!rest.reading?.loadingOlder) return rest;
    const { loadingOlder: _loading, ...reading } = rest.reading;
    return { ...rest, reading };
  }

  function cachePage(sessionId: SessionId, page: SessionContent) {
    for (const { items: loaded } of page.turns) {
      for (const item of loaded) {
        const stored = itemStore(sessionId, item.id);
        if (stored.getSnapshot() === undefined) stored.set(item);
      }
    }
  }

  function readWindow(sessionId: SessionId, target: HistoryAction): void {
    const entry = liveSubs.get(sessionId);
    const view = views.get(sessionId);
    if (!entry || view?.status !== "ready") return;
    delete entry.pendingRead;
    if (
      target !== "latest" &&
      target !== "newer" &&
      view.reading?.turns.some(
        (turn) => turn.id === target.turnId && (!target.itemId || turn.itemIds.includes(target.itemId)),
      )
    ) {
      if (view.readingRequest) setView(cancelReading(view, entry));
      return;
    }
    if (
      target === "latest" ||
      (target !== "newer" &&
        view.turns.some(
          (turn) => turn.id === target.turnId && (!target.itemId || turn.itemIds.includes(target.itemId)),
        ))
    ) {
      entry.reading?.abort();
      delete entry.reading;
      const tail = discardReading(view);
      if (tail !== view) setView(tail);
      return;
    }
    const newerCursor = target === "newer" ? view.reading?.newerCursor : undefined;
    if (!entry.live) {
      entry.pendingRead = target;
      setView({ ...view, readingRequest: { target } });
      return;
    }
    const generation = newerCursor?.generation ?? view.olderCursor?.generation;
    if (generation === undefined) {
      setView({
        ...view,
        readingRequest: { target, error: toRpcError(new Error("The item is no longer in the active history")) },
      });
      return;
    }
    let params: ParamsOf<"session/readWindow">;
    if (target === "newer") {
      if (!newerCursor) return;
      params = { sessionId, newerCursor };
    } else params = { sessionId, generation, ...target };
    entry.reading?.abort();
    const operation = new AbortController();
    entry.reading = operation;
    setView({ ...view, readingRequest: { target } });
    const current = () =>
      liveSubs.get(sessionId) === entry && entry.reading === operation ? liveView(sessionId) : undefined;
    request("session/readWindow", params, { signal: operation.signal })
      .then((page) => {
        const latest = current();
        if (!latest) return;
        if (
          (page.olderCursor && page.olderCursor.generation !== generation) ||
          (page.newerCursor &&
            (page.newerCursor.generation !== generation || page.newerCursor.afterSeq <= (newerCursor?.afterSeq ?? 0)))
        )
          throw new Error("Invalid history window cursor");
        if (
          target !== "newer" &&
          !page.turns.some(
            ({ turn, items }) =>
              turn.id === target.turnId && (!target.itemId || items.some((i) => i.id === target.itemId)),
          )
        )
          throw new Error("Missing history window target");
        const previous = target === "newer" ? latest.reading : undefined;
        const { readingRequest: _pending, ...base } = previous ? latest : discardReading(latest);
        cachePage(sessionId, page);
        const turns = toTurnViews(page);
        const markers = mergeMarkers(previous?.markers, page.markers, (m) => m.seq);
        const compactions = mergeMarkers(previous?.compactions, page.compactions, (c) => c.id);
        const olderCursor = previous ? previous.olderCursor : page.olderCursor;
        const turnOffset = previous ? previous.turnOffset : page.turnOffset;
        const reading: ReadingHistory = {
          turns: previous ? prependTurns(turns, [...previous.turns]) : turns,
          ...(olderCursor ? { olderCursor } : {}),
          ...(turnOffset ? { turnOffset } : {}),
          ...(page.newerCursor ? { newerCursor: page.newerCursor } : {}),
          ...(markers ? { markers } : {}),
          ...(compactions ? { compactions } : {}),
          ...(previous?.loadingOlder ? { loadingOlder: true } : {}),
          ...(previous?.olderError ? { olderError: previous.olderError } : {}),
        };
        delete entry.reading;
        setView({ ...base, reading });
      })
      .catch((error: unknown) => {
        const latest = current();
        if (!latest) return;
        delete entry.reading;
        setView({ ...latest, readingRequest: { target, error: toRpcError(error) } });
        if (businessCode(error) === "session.history_stale") runSubscribeRequest(sessionId, entry, true);
      });
  }

  function readOlder(sessionId: SessionId): void {
    const entry = liveSubs.get(sessionId);
    const view = liveView(sessionId);
    const detached = !!view?.reading;
    const range = view?.reading ?? view;
    const cursor = range?.olderCursor;
    if (!entry || !view || range?.loadingOlder || !cursor || entry.reading) return;
    const update = (live: SessionView, change: (slice: ReadingHistory) => ReadingHistory) => {
      if (detached && live.reading) setView({ ...live, reading: change(live.reading) });
      else {
        const { olderCursor: _cursor, turnOffset: _offset, loadingOlder: _loading, olderError: _error, ...tail } = live;
        setView({ ...tail, ...change(live) });
      }
    };
    const { generation } = entry;
    update(view, ({ olderError: _error, ...rest }) => ({ ...rest, loadingOlder: true }));
    const current = () => {
      const latest = liveView(sessionId);
      const slice = detached ? latest?.reading : latest;
      return liveSubs.get(sessionId) === entry && entry.generation === generation && slice?.olderCursor === cursor
        ? latest
        : undefined;
    };
    request("session/readPage", { sessionId, cursor })
      .then((page) => {
        const live = current();
        if (!live) return;
        if (
          page.olderCursor &&
          (page.olderCursor.generation !== cursor.generation || page.olderCursor.beforeSeq >= cursor.beforeSeq)
        )
          throw new Error("Invalid history continuation");
        cachePage(sessionId, page);
        update(live, (slice) => {
          const { olderCursor: _cursor, turnOffset: _offset, loadingOlder: _loading, ...base } = slice;
          const compactions = mergeMarkers(page.compactions, slice.compactions, (c) => c.id);
          const markers = mergeMarkers(page.markers, slice.markers, (m) => m.seq);
          return {
            ...base,
            turns: prependTurns(slice.turns, toTurnViews(page)),
            ...(page.olderCursor ? { olderCursor: page.olderCursor } : {}),
            ...(page.turnOffset ? { turnOffset: page.turnOffset } : {}),
            ...(compactions ? { compactions } : {}),
            ...(markers ? { markers } : {}),
          };
        });
      })
      .catch((error: unknown) => {
        const latest = current();
        if (!latest) return;
        if (businessCode(error) === "session.history_stale") {
          runSubscribeRequest(sessionId, entry, true);
        } else {
          update(latest, ({ loadingOlder: _loading, ...base }) => ({ ...base, olderError: toRpcError(error) }));
        }
      });
  }

  async function readItem(sessionId: SessionId, turnId: TurnId, itemId: ItemId): Promise<void> {
    const entry = liveSubs.get(sessionId);
    const store = items.get(sessionId)?.get(itemId);
    const preview = store?.getSnapshot();
    if (!entry?.live || !store || !preview?.deferred) return;
    const { version } = preview.deferred;
    const { generation } = entry;
    const valid = () =>
      liveSubs.get(sessionId) === entry && entry.generation === generation && store.getSnapshot() === preview;
    try {
      const full = await readDeferredItem(
        preview,
        (offset) => request("session/readItem", { sessionId, turnId, itemId, version, offset }),
        valid,
      );
      if (full && valid()) store.set(full);
    } catch (error) {
      if (!valid()) return;
      if (businessCode(error) === "session.history_stale") runSubscribeRequest(sessionId, entry, true);
      throw error;
    }
  }

  function acquireSub(sessionId: SessionId): void {
    const existing = liveSubs.get(sessionId);
    if (existing !== undefined) {
      existing.refs += 1;
      syncStores(panesStore.getSnapshot());
      return;
    }
    const entry: LiveSubscription = { refs: 1, generation: 0, live: false, buffer: [], cursor: 0 };
    liveSubs.set(sessionId, entry);
    runSubscribeRequest(sessionId, entry);
  }

  function releaseSub(sessionId: SessionId): void {
    const existing = liveSubs.get(sessionId);
    if (existing === undefined) return;
    existing.refs -= 1;
    if (existing.refs > 0) return;
    const held = views.get(sessionId);
    if (held) views.set(sessionId, cancelReading(held, existing));
    liveSubs.delete(sessionId);
    existing.live = false;
    sendUnsubscribe(sessionId);
  }

  function setPaneTarget(pane: PaneId, target: Target, save: boolean): void {
    const prevPanes = panesStore.getSnapshot();
    const prevTarget = pane === "primary" ? prevPanes.primary.target : (prevPanes.secondary?.target ?? null);
    if (sameTarget(prevTarget, target)) {
      const sid = sessionIdOf(target);
      if (sid !== undefined) setUnread(sid, false);
      if (prevPanes.activePane !== pane && (pane === "primary" || prevPanes.secondary !== null)) {
        syncStores({ ...prevPanes, activePane: pane });
      }
      return;
    }
    const prevSid = sessionIdOf(prevTarget);
    const nextSid = sessionIdOf(target);

    if (prevSid !== undefined) releaseSub(prevSid);

    const nextPanes: PanesState =
      pane === "primary"
        ? { ...prevPanes, primary: { target, view: null }, activePane: "primary" }
        : { ...prevPanes, secondary: { target, view: null }, activePane: "secondary" };
    syncStores(nextPanes);

    if (nextSid !== undefined) {
      setUnread(nextSid, false);
      acquireSub(nextSid);
    }
    if (save && restored && pane === "primary") saveCurrent(target);
  }

  function setAsideSession(sessionId: SessionId | null): void {
    const prevPanes = panesStore.getSnapshot();
    const prevSid = sessionIdOf(prevPanes.aside?.target ?? null);
    const nextSid = sessionId ?? undefined;
    if (prevSid === nextSid) {
      if (sessionId !== null) setUnread(sessionId, false);
      return;
    }
    if (prevSid !== undefined) releaseSub(prevSid);
    const aside: PaneState | null = sessionId === null ? null : { target: { kind: "session", sessionId }, view: null };
    syncStores({ ...prevPanes, aside });
    if (sessionId !== null) {
      setUnread(sessionId, false);
      acquireSub(sessionId);
    }
  }

  function registerSubagentViewer(viewer: (sessionId: SessionId, rootSessionId: SessionId) => void): () => void {
    subagentViewer = viewer;
    return () => {
      if (subagentViewer === viewer) subagentViewer = null;
    };
  }

  function open(sessionId: SessionId): void {
    viewModeStore.set("chat");
    const all = list.getSnapshot();
    const summary = all.find((item) => item.id === sessionId);
    // Viewing a subagent keeps its root main session on the left and delegates the child to the right Workbench panel
    // tab when registered (or falls back to dual-pane split view in headless/minimal profiles without `panel`).
    if (summary?.kind === "subagent" && summary.parentSessionId !== undefined) {
      const root = findRootAncestor(summary, all);
      if (root !== undefined) {
        if (subagentViewer !== null) {
          const panes = panesStore.getSnapshot();
          if (sessionIdOf(panes.secondary?.target ?? null) === root.id) {
            closeSplit();
          }
          const latest = panesStore.getSnapshot();
          if (sessionIdOf(latest.primary.target) !== root.id) {
            setPaneTarget("primary", { kind: "session", sessionId: root.id }, true);
          } else if (latest.activePane !== "primary") {
            syncStores({ ...latest, activePane: "primary" });
          }
          setUnread(sessionId, false);
          subagentViewer(sessionId, root.id);
          return;
        }
        const panes = panesStore.getSnapshot();
        if (sessionIdOf(panes.primary.target) !== root.id) {
          setPaneTarget("primary", { kind: "session", sessionId: root.id }, true);
        }
        setPaneTarget("secondary", { kind: "session", sessionId }, false);
        return;
      }
    }

    const panes = panesStore.getSnapshot();
    // If session is already visible in either main pane, just focus that pane instead of duplicating it!
    if (sessionIdOf(panes.primary.target) === sessionId) {
      setUnread(sessionId, false);
      if (panes.activePane !== "primary") syncStores({ ...panes, activePane: "primary" });
      return;
    }
    if (sessionIdOf(panes.secondary?.target ?? null) === sessionId) {
      setUnread(sessionId, false);
      if (panes.activePane !== "secondary") syncStores({ ...panes, activePane: "secondary" });
      return;
    }
    // Navigating from an active fallback parent+subagent split pane to a different top-level session closes the child split.
    if (panes.secondary !== null && panes.activePane === "secondary") {
      const secSid = sessionIdOf(panes.secondary.target);
      const secSummary = secSid === undefined ? undefined : all.find((item) => item.id === secSid);
      if (secSummary?.kind === "subagent" && secSummary.parentSessionId === sessionIdOf(panes.primary.target)) {
        closeSplit();
        setPaneTarget("primary", { kind: "session", sessionId }, true);
        return;
      }
    }
    setPaneTarget(panes.activePane, { kind: "session", sessionId }, true);
  }

  function openNew(projectId: ProjectId | null, save = true): void {
    viewModeStore.set("chat");
    const panes = panesStore.getSnapshot();
    const target: Target = { kind: "new", projectId };
    // Never mount the exact same "new" target in both panes simultaneously (avoids colliding composer drafts).
    if (sameTarget(panes.primary.target, target)) {
      if (panes.activePane !== "primary") syncStores({ ...panes, activePane: "primary" });
      return;
    }
    if (panes.secondary !== null && sameTarget(panes.secondary.target, target)) {
      if (panes.activePane !== "secondary") syncStores({ ...panes, activePane: "secondary" });
      return;
    }
    setPaneTarget(panes.activePane, target, save);
  }

  function openInSplit(sessionId: SessionId): void {
    const summary = list.getSnapshot().find((item) => item.id === sessionId);
    if (summary?.kind === "subagent" && subagentViewer !== null) {
      open(sessionId);
      return;
    }
    viewModeStore.set("chat");
    const panes = panesStore.getSnapshot();
    if (sessionIdOf(panes.primary.target) === sessionId) {
      setUnread(sessionId, false);
      syncStores({ ...panes, activePane: "primary" });
      return;
    }
    setPaneTarget("secondary", { kind: "session", sessionId }, false);
  }

  function closeSplit(): void {
    const panes = panesStore.getSnapshot();
    if (panes.secondary === null) return;
    const secSid = sessionIdOf(panes.secondary.target);
    if (secSid !== undefined) releaseSub(secSid);
    syncStores({ primary: panes.primary, secondary: null, activePane: "primary", aside: panes.aside });
  }

  function focusPane(pane: PaneId): void {
    const panes = panesStore.getSnapshot();
    if (pane === "secondary" && panes.secondary === null) return;
    if (panes.activePane === pane) return;
    syncStores({ ...panes, activePane: pane });
  }

  function forget(id: SessionId): void {
    const summary = list.getSnapshot().find((item) => item.id === id);
    if (summary !== undefined) list.update((current) => current.filter((item) => item.id !== id));
    held.delete(id);
    setUnread(id, false);
    // Host dropped subscriptions with the session; remove local entry without sending unsubscribe.
    liveSubs.get(id)?.reading?.abort();
    liveSubs.delete(id);
    dropView(id);

    const panes = panesStore.getSnapshot();
    let primary = panes.primary;
    let secondary = panes.secondary;
    let aside = panes.aside;
    let activePane = panes.activePane;
    let changed = false;

    if (sessionIdOf(aside?.target ?? null) === id) {
      aside = null;
      changed = true;
    }
    if (sessionIdOf(secondary?.target ?? null) === id) {
      secondary = null;
      activePane = "primary";
      changed = true;
    }
    if (sessionIdOf(primary.target) === id) {
      const fallback: Target = { kind: "new", projectId: summary?.projectId ?? null };
      primary = { target: fallback, view: null };
      if (secondary !== null && sameTarget(secondary.target, fallback)) {
        secondary = null;
        activePane = "primary";
      }
      if (restored) saveCurrent(fallback);
      changed = true;
    }
    if (changed) {
      syncStores({ primary, secondary, activePane, aside });
    }
  }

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

  function restore(): void {
    if (restored) return;
    const status = listState.getSnapshot().status;
    if (status === "loading" || settings.status() === "loading") return;
    restored = true;
    const saved = settings.lastOpened();
    if (status === "error" || saved === undefined) {
      savedLastOpened = null;
      openNew(null, false);
      return;
    }
    savedLastOpened = saved;
    if (
      saved !== null &&
      list.getSnapshot().some((summary) => summary.id === saved && summary.archivedAt === undefined)
    )
      open(saved);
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
      if (read !== reads) return;
      const error = toRpcError(thrown);
      const code = businessCode(error);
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

  function liveView(sessionId: SessionId): SessionView | undefined {
    const sub = liveSubs.get(sessionId);
    if (sub === undefined || !sub.live) return undefined;
    const view = views.get(sessionId);
    return view?.status === "ready" ? view : undefined;
  }

  function withTurn(view: SessionView, turnId: string, change: (turn: TurnView) => TurnView): readonly TurnView[] {
    const index = view.turns.findLastIndex((turn) => turn.id === turnId);
    const current = view.turns[index];
    if (!current) return view.turns;
    const updated = change(current);
    return updated === current ? view.turns : view.turns.with(index, updated);
  }

  function bufferUpdate(
    sessionId: SessionId,
    seq: number | undefined,
    apply: () => void,
    cursor?: number,
    alwaysReplay?: boolean,
  ): boolean {
    const sub = liveSubs.get(sessionId);
    if (!sub) return false;
    if (!sub.live) {
      if (sub.buffer && sub.buffer.length < 512) {
        if (cursor !== undefined || seq !== undefined || alwaysReplay === true) {
          sub.buffer.push({ seq: seq ?? 0, cursor, ...(alwaysReplay ? { alwaysReplay: true } : {}), apply });
        }
      } else sub.buffer = null;
      return true;
    }
    if (cursor === undefined) return false;
    if (cursor <= sub.cursor) return true;
    if (cursor !== sub.cursor + 1) {
      runSubscribeRequest(sessionId, sub, true);
      return true;
    }
    sub.cursor = cursor;
    return false;
  }

  const client: SessionsModel = {
    replyTiming: createReplyTiming(
      (target) => {
        if (options.canTimeReplies?.() === false || options.isInWorkbench?.() === false) return false;
        if (viewModeStore.getSnapshot() !== "chat") return false;
        const panes = panesStore.getSnapshot();
        return [panes.primary, panes.secondary, panes.aside].some((pane) => sameTarget(pane?.target ?? null, target));
      },
      (sessionId, turnId, ms) => {
        const view = views.get(sessionId);
        if (!view || view.windowFirstTextMs?.has(turnId) || view.turns.at(-1)?.id !== turnId) return;
        const times = new Map(view.windowFirstTextMs);
        if (times.size >= 64) {
          const oldest = times.keys().next().value;
          if (oldest !== undefined) times.delete(oldest);
        }
        times.set(turnId, ms);
        setView({ ...view, windowFirstTextMs: times });
      },
    ),
    readOlder,
    readWindow,
    readItem,
    followOwnTurn(sessionId, turnId) {
      const view = views.get(sessionId);
      const sub = liveSubs.get(sessionId);
      if (view && sub) {
        delete sub.pendingRead;
        sub.reading?.abort();
        delete sub.reading;
        setView({ ...discardReading(view), ownTurnId: turnId });
      }
    },
    listSource: list,
    listStateSource: listState,
    currentSource: currentStore,
    panesSource: panesStore,
    viewModeSource: viewModeStore,
    itemSource: itemStore,
    list: () => list.getSnapshot(),
    listByProject: (projectId) => list.getSnapshot().filter((summary) => summary.projectId === projectId),
    get: (id) => list.getSnapshot().find((summary) => summary.id === id),
    hasUnread: (id) => listState.getSnapshot().unread.includes(id),
    getItem: (sessionId, id) => items.get(sessionId)?.get(id)?.getSnapshot(),
    reload,

    open(sessionId) {
      restored = true;
      open(sessionId);
    },
    openNew(projectId) {
      restored = true;
      openNew(projectId);
    },
    replacePrimaryWithNew(projectId) {
      restored = true;
      const panes = panesStore.getSnapshot();
      const target: Target = { kind: "new", projectId };
      if (sameTarget(panes.primary.target, target)) return;
      if (panes.secondary !== null && sameTarget(panes.secondary.target, target)) {
        closeSplit();
      }
      setPaneTarget("primary", target, true);
    },
    markRead(sessionId) {
      setUnread(sessionId, false);
    },
    markAllRead() {
      if (listState.getSnapshot().unread.length === 0) return;
      patchListState({ unread: [] });
    },
    openInSplit(sessionId) {
      restored = true;
      openInSplit(sessionId);
    },
    closeSplit,
    focusPane,
    setViewMode(mode) {
      viewModeStore.set(mode);
      if (mode === "chat") {
        const panes = panesStore.getSnapshot();
        const primarySid = sessionIdOf(panes.primary.target);
        const secondarySid = sessionIdOf(panes.secondary?.target ?? null);
        const asideSid = sessionIdOf(panes.aside?.target ?? null);
        if (primarySid !== undefined) setUnread(primarySid, false);
        if (secondarySid !== undefined) setUnread(secondarySid, false);
        if (asideSid !== undefined) setUnread(asideSid, false);
      }
    },
    setAsideSession,
    registerSubagentViewer,
    isSessionVisible,

    resubscribe(sessionId) {
      const targetId = sessionId ?? activeSessionId();
      if (targetId === undefined) return;
      const panes = panesStore.getSnapshot();
      const mounted =
        sessionIdOf(panes.primary.target) === targetId ||
        sessionIdOf(panes.secondary?.target ?? null) === targetId ||
        sessionIdOf(panes.aside?.target ?? null) === targetId;
      if (!mounted) return;
      const entry = liveSubs.get(targetId);
      if (entry !== undefined) {
        runSubscribeRequest(targetId, entry);
      } else {
        acquireSub(targetId);
      }
    },

    async rename(id, title) {
      upsert((await request("session/rename", { sessionId: id, title })).session);
    },

    async remove(id, workspace) {
      // Populated scratch folders have a separate explicit decision. Never turn a save into permission to delete.
      if (!workspace && options.prepareRemoval && !(await options.prepareRemoval(id))) return false;
      await request("session/delete", { sessionId: id, ...(workspace ? { workspace } : {}) });
      forget(id);
      return true;
    },

    async updateMeta(id, patch) {
      const { session } = await request("session/updateMeta", {
        sessionId: id,
        ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      });
      upsert(session);
    },

    async exportMarkdown(id, includeToolOutputs) {
      return await request("session/exportMarkdown", {
        sessionId: id,
        ...(includeToolOutputs !== undefined ? { includeToolOutputs } : {}),
      });
    },

    async fork(id, turnId, cut, workspace) {
      const { session } = await request("session/fork", {
        sessionId: id,
        turnId,
        cut,
        ...(workspace !== undefined ? { workspace } : {}),
      });
      upsert(session);
      return session.id;
    },

    async connected() {
      const reading = reload();
      const activeIds = new Set(liveSubs.keys());
      for (const cached of [...views.keys()]) {
        if (!activeIds.has(cached)) dropView(cached);
      }
      for (const [sid, entry] of liveSubs.entries()) {
        runSubscribeRequest(sid, entry);
      }
      await reading;
    },

    settingsChanged: restore,

    projectsChanged() {
      for (const sent of [...held.values()]) upsert(sent);
      const panes = panesStore.getSnapshot();
      const checkNew = (target: Target | null): boolean =>
        target?.kind === "new" &&
        target.projectId !== null &&
        projects.status() === "ready" &&
        !projects.registered(target.projectId);
      const primaryNeedsReset = checkNew(panes.primary.target);
      const secondaryNeedsReset = panes.secondary !== null && checkNew(panes.secondary.target);
      if (primaryNeedsReset) {
        setPaneTarget("primary", { kind: "new", projectId: null }, true);
      }
      if (secondaryNeedsReset) {
        const afterPrimary = panesStore.getSnapshot();
        if (sameTarget(afterPrimary.primary.target, { kind: "new", projectId: null })) {
          closeSplit();
        } else {
          setPaneTarget("secondary", { kind: "new", projectId: null }, false);
        }
      }
    },

    dispose() {
      for (const sid of [...liveSubs.keys()]) {
        liveSubs.get(sid)?.reading?.abort();
        liveSubs.delete(sid);
        sendUnsubscribe(sid);
      }
    },

    applySessionUpdated({ session }) {
      const before = list.getSnapshot().find((item) => item.id === session.id);
      upsert(session);
      if (
        !isSessionVisible(session.id) &&
        before?.lastTurn?.status === "running" &&
        session.lastTurn?.status === "completed"
      ) {
        setUnread(session.id, true);
      }
    },

    applySessionRemoved: ({ sessionId }) => forget(sessionId),

    applyTurnStarted(payload) {
      const { sessionId, seq, turn } = payload;
      if (bufferUpdate(sessionId, seq, () => client.applyTurnStarted(payload), payload.subscriptionCursor)) return;
      const view = liveView(sessionId);
      if (view === undefined) return;
      if (view.turns.at(-1)?.id === turn.id) return;
      const turns =
        turn.retryOf === undefined
          ? view.turns
          : view.turns.map((existing) =>
              existing.id === turn.retryOf && !existing.superseded ? { ...existing, superseded: true } : existing,
            );
      const clearFinishedTodos =
        turn.retryOf === undefined &&
        view.todos !== undefined &&
        view.todos.todos.every((item) => item.status === "completed");
      if (clearFinishedTodos) {
        const { todos: _cleared, ...rest } = view;
        setView({ ...rest, seq, turns: [...turns, { ...turn, superseded: false, itemIds: [] }] });
      } else {
        setView({ ...view, seq, turns: [...turns, { ...turn, superseded: false, itemIds: [] }] });
      }
    },

    applyItemStarted(payload) {
      const { sessionId, seq, turnId, item } = payload;
      if (bufferUpdate(sessionId, seq, () => client.applyItemStarted(payload), payload.subscriptionCursor)) return;
      const view = liveView(sessionId);
      if (view === undefined) return;
      itemStore(sessionId, item.id).set(item);
      const turns = withTurn(view, turnId, (turn) =>
        turn.itemIds.includes(item.id) ? turn : { ...turn, itemIds: [...turn.itemIds, item.id] },
      );
      setView({ ...view, seq, turns });
    },

    applyItemDelta(payload) {
      const { sessionId, itemId, delta } = payload;
      if (bufferUpdate(sessionId, undefined, () => client.applyItemDelta(payload), payload.subscriptionCursor)) return;
      if (liveView(sessionId) === undefined) return;
      const store = items.get(sessionId)?.get(itemId);
      const item = store?.getSnapshot();
      if (store === undefined || item === undefined) return;
      store.set(foldDelta(item, delta));
    },

    applyItemCompleted(payload) {
      const { sessionId, seq, turnId, item } = payload;
      if (bufferUpdate(sessionId, seq, () => client.applyItemCompleted(payload), payload.subscriptionCursor)) return;
      const view = liveView(sessionId);
      if (view === undefined) return;
      itemStore(sessionId, item.id).set(item);
      const nextTodos = extractTodosFromItem(item, turnId);
      if (nextTodos === undefined) {
        setView({ ...view, seq });
      } else if (nextTodos === null) {
        const { todos: _cleared, ...rest } = view;
        setView({ ...rest, seq });
      } else {
        setView({ ...view, seq, todos: nextTodos });
      }
    },

    applyTurnCompleted(payload) {
      const { sessionId, seq, turn } = payload;
      if (bufferUpdate(sessionId, seq, () => client.applyTurnCompleted(payload), payload.subscriptionCursor)) return;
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

    applyCompactionUpdated(payload) {
      const { sessionId, compaction } = payload;
      if (bufferUpdate(sessionId, compaction.afterSeq, () => client.applyCompactionUpdated(payload))) return;
      const view = liveView(sessionId);
      if (view === undefined) return;
      const prev = view.compactions ?? [];
      const idx = prev.findIndex((c) => c.id === compaction.id);
      const next = idx === -1 ? [...prev, compaction] : prev.map((c, i) => (i === idx ? compaction : c));
      setView({ ...view, seq: Math.max(view.seq, compaction.afterSeq), compactions: next });
    },

    applyMarkersUpdated(payload) {
      const { sessionId, seq, markers } = payload;
      if (bufferUpdate(sessionId, seq, () => client.applyMarkersUpdated(payload))) return;
      const view = liveView(sessionId);
      if (view === undefined) return;
      if (payload.resync) {
        const entry = liveSubs.get(sessionId);
        if (entry) runSubscribeRequest(sessionId, entry, true);
        return;
      }
      const { markers: _prev, ...rest } = view;
      setView({
        ...rest,
        seq: Math.max(view.seq, seq),
        ...(markers.length > 0 ? { markers } : {}),
      });
    },

    applyStatsUpdated(payload) {
      const { sessionId, stats } = payload;
      if (bufferUpdate(sessionId, undefined, () => client.applyStatsUpdated(payload), undefined, true)) return;
      const view = liveView(sessionId);
      if (view === undefined) return;
      setView({ ...view, stats });
    },

    applySessionRewound(payload) {
      const { sessionId, seq, removedTurnIds, compactions, markers, inheritedTurns, todos } = payload;
      if (bufferUpdate(sessionId, seq, () => client.applySessionRewound(payload))) return;
      const view = liveView(sessionId);
      if (view === undefined) return;
      if (payload.resync || view.olderCursor || view.reading || view.readingRequest) {
        const entry = liveSubs.get(sessionId);
        if (entry) runSubscribeRequest(sessionId, entry, true);
        return;
      }
      const removed = new Set<TurnId>(removedTurnIds);
      const stores = items.get(sessionId);
      const keptTurns: TurnView[] = [];
      for (const turn of view.turns) {
        if (removed.has(turn.id)) {
          for (const itemId of turn.itemIds) {
            stores?.get(itemId)?.set(undefined);
            stores?.delete(itemId);
          }
          continue;
        }
        keptTurns.push(turn);
      }
      const { compactions: _prevCompactions, markers: _prevMarkers, todos: prevTodos, ...rest } = view;
      const nextTodos =
        todos !== undefined
          ? (todos ?? undefined)
          : prevTodos !== undefined && removed.has(prevTodos.turnId)
            ? undefined
            : prevTodos;
      const forkedFrom =
        view.forkedFrom !== null && inheritedTurns !== undefined
          ? { ...view.forkedFrom, inheritedTurns }
          : view.forkedFrom;
      setView({
        ...rest,
        seq: Math.max(view.seq, seq),
        turns: keptTurns,
        forkedFrom,
        ...(compactions !== undefined && compactions.length > 0 ? { compactions } : {}),
        ...(markers !== undefined && markers.length > 0 ? { markers } : {}),
        ...(nextTodos !== undefined ? { todos: nextTodos } : {}),
      });
      const entry = liveSubs.get(sessionId);
      if (entry) runSubscribeRequest(sessionId, entry, true);
    },
  };
  return client;
}
