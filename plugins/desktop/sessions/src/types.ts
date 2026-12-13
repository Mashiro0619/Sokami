// The public types of the desktop plugin `sessions`: the client other desktop plugins use as ctx.sessions.

import type { ItemId, ProjectId, SessionId, TurnId } from "@sokami/contracts";
import type {
  CompactionEntry,
  ForkCut,
  Item,
  SessionContent,
  SessionMarker,
  SessionStats,
  SessionSummary,
  SessionTodoState,
  SessionWindow,
  Turn,
} from "@sokami/host-sessions/protocol";
import type { RpcError } from "@sokami/rpc";
import type { Source } from "@sokami/store";
import type { ReplyObservation, ReplyWait } from "./reply-timing.ts";

/** What is open: a session, or the "new session" place of a project or of no project. */
export type Target = { kind: "session"; sessionId: SessionId } | { kind: "new"; projectId: ProjectId | null };

/** Which pane in dual-pane Split View is targeted or focused. */
export type PaneId = "primary" | "secondary";

/** Workbench center mode: normal/split conversation vs multi-session overview card grid. */
export type WorkbenchViewMode = "chat" | "overview";

/** Whether the list has been read. `ready` is never left again. */
export type ListStatus = "loading" | "ready" | "error";

/** A projected turn and the range of item IDs currently loaded in the interface. */
export type TurnView = Turn & {
  /** Another turn's `retryOf` points at this one. */
  readonly superseded: boolean;
  /** The turn's items in the order they were produced. */
  readonly itemIds: readonly ItemId[];
  readonly partialStart?: true;
  readonly partialEnd?: true;
};

/** Where a forked session came from: the source session, the turn and the cut, and how many turns were copied. */
export type ForkOrigin = NonNullable<SessionContent["forkedFrom"]>;

export type HistoryTarget = { readonly turnId: TurnId; readonly itemId?: ItemId };
export type HistoryAction = HistoryTarget | "newer" | "latest";

/** A contiguous reading range. The subscribed tail retains its own cursors, items and execution state. */
export type ReadingHistory = Pick<
  SessionView,
  "turns" | "turnOffset" | "olderCursor" | "loadingOlder" | "olderError" | "compactions" | "markers"
> & {
  readonly newerCursor?: NonNullable<SessionWindow["newerCursor"]>;
};

/** The content of an open session as the interface holds it. */
export interface SessionView {
  readonly reading?: ReadingHistory;
  readonly readingRequest?: { readonly target: Exclude<HistoryAction, "latest">; readonly error?: RpcError };
  readonly sessionId: SessionId;
  /** `loading`: subscribed and nothing to show yet. `ready` also while a cached copy is being refreshed. */
  readonly status: "loading" | "ready" | "error";
  /** The error of the failed subscription; only with `error`. */
  readonly error: RpcError | null;
  /** The session event the content corresponds to. */
  readonly seq: number;
  readonly turns: readonly TurnView[];
  /** Older history is requested explicitly. The cursor is immutable for this boundary. */
  readonly olderCursor?: NonNullable<SessionContent["olderCursor"]>;
  readonly turnOffset?: number;
  readonly loadingOlder?: boolean;
  readonly olderError?: RpcError;
  /** Receipt of a turn started from this window only. */
  readonly ownTurnId?: TurnId;
  /** Recent confirmed sends to first visible reply text, measured only in this window. */
  readonly windowFirstTextMs?: ReadonlyMap<TurnId, number>;
  /** Compaction checkpoints in this session, when any exist. */
  readonly compactions?: readonly CompactionEntry[];
  /** Coalesced model/reasoning/protocol and permission-mode switch markers, when any exist. */
  readonly markers?: readonly SessionMarker[];
  /** Whole-log session telemetry and token usage totals, or `null` before any activity. */
  readonly stats: SessionStats | null;
  /** Active in-session task checklist projected from `todo_write`, omitted when cleared or unused. */
  readonly todos?: SessionTodoState;
  /**
   * Where the session was forked from: its first `inheritedTurns` turns are the copied ones. `null` for a
   * session that is not a fork, and before the content has arrived.
   */
  readonly forkedFrom: ForkOrigin | null;
}

export interface ListState {
  readonly status: ListStatus;
  /** The error of the failed read; only with `error`. */
  readonly error: RpcError | null;
  /** The sessions whose reply finished while they were not visible. */
  readonly unread: readonly SessionId[];
}

export interface CurrentState {
  /** `null` until the last opened session has been restored. */
  readonly current: Target | null;
  /** The content of the current session; `null` at a "new session" place. */
  readonly view: SessionView | null;
}

export interface PaneState {
  readonly target: Target | null;
  readonly view: SessionView | null;
}

export interface PanesState {
  readonly primary: PaneState;
  readonly secondary: PaneState | null;
  readonly activePane: PaneId;
  /** Session live-mounted inside the right Workbench panel (e.g. active subagent detail view), if any. */
  readonly aside: PaneState | null;
}

export interface SessionMetaPatch {
  readonly archived?: boolean;
  readonly pinned?: boolean;
  readonly tags?: string[];
}

/**
 * `ctx.sessions`: the mirror of the Host's sessions, single or dual-pane split view, overview mode,
 * and live ref-counted subscriptions folded from notifications.
 */
export interface SessionsClient {
  readonly listStatus: ListStatus;
  readonly listError: RpcError | null;
  /** Every session, most recent activity first. */
  list(): readonly SessionSummary[];
  /** The sessions of a project, or with `null` those that have none (any more). */
  listByProject(projectId: ProjectId | null): readonly SessionSummary[];
  get(id: SessionId): SessionSummary | undefined;
  hasUnread(id: SessionId): boolean;
  /** Reads the list again. Never rejects. */
  reload(): Promise<void>;

  readonly current: Target | null;
  /** Makes the session the active pane's current place and subscribes to it. */
  open(sessionId: SessionId): void;
  /** Goes to a "new session" place in the active pane. */
  openNew(projectId: ProjectId | null): void;
  /** Clears the in-memory unread badge for a single session without leaving the current view. */
  markRead(sessionId: SessionId): void;
  /** Clears every in-memory unread badge across all sessions. */
  markAllRead(): void;
  /** Opens `sessionId` in the secondary side-by-side Split View pane (and focuses it). */
  openInSplit(sessionId: SessionId): void;
  /** Closes the secondary Split View pane and focuses primary. */
  closeSplit(): void;
  /** Switches active focus between `primary` and `secondary` panes (syncing `currentSource`). */
  focusPane(pane: PaneId): void;
  /** Switches workbench center between `"chat"` and `"overview"` card grid. */
  setViewMode(mode: WorkbenchViewMode): void;
  /** Mounts or clears a live-subscribed session in the right Workbench panel without changing `current`. */
  setAsideSession(sessionId: SessionId | null): void;
  /**
   * Registers the viewer invoked when `open(sessionId)` targets a child subagent (keeping the root parent
   * in `primary` and routing the child to the right Workbench panel instead of opening a third column).
   * Returns a cleanup function; automatically revoked when the caller unloads.
   */
  registerSubagentViewer(openSubagent: (sessionId: SessionId, rootSessionId: SessionId) => void): () => void;
  /** True when `viewMode === "chat"` and `sessionId` is displayed in `primary`, `secondary`, or `aside`. */
  isSessionVisible(sessionId: SessionId): boolean;

  readonly view: SessionView | null;
  /** An item of a session whose content is held. Item ids are unique within one session only. */
  getItem(sessionId: SessionId, id: ItemId): Item | undefined;
  /** Subscribes to the active pane's session (or given session) again, after a failure. */
  resubscribe(sessionId?: SessionId): void;
  readOlder(sessionId: SessionId): void;
  readWindow(sessionId: SessionId, target: HistoryAction): void;
  readItem(sessionId: SessionId, turnId: TurnId, itemId: ItemId): Promise<void>;
  followOwnTurn(sessionId: SessionId, turnId: TurnId): void;
  readonly replyTiming: {
    begin(target: Target): ReplyWait | undefined;
    observe(sessionId: SessionId, turnId: TurnId): ReplyObservation | undefined;
  };

  rename(id: SessionId, title: string): Promise<void>;
  remove(id: SessionId): Promise<boolean>;
  /** Updates archive, pin, or tags metadata via `session/updateMeta`. */
  updateMeta(id: SessionId, patch: SessionMetaPatch): Promise<void>;
  /** Exports a session transcript to Markdown via `session/exportMarkdown`. */
  exportMarkdown(id: SessionId, includeToolOutputs?: boolean): Promise<{ markdown: string; suggestedFilename: string }>;
  /**
   * Forks the session at one of its turns. Resolves with the id of the new session once it is in the list;
   * the current place stays where it is. Cancelling the workspace picker returns null.
   */
  fork(id: SessionId, turnId: TurnId, cut: ForkCut): Promise<SessionId | null>;

  readonly listSource: Source<readonly SessionSummary[]>;
  readonly listStateSource: Source<ListState>;
  readonly currentSource: Source<CurrentState>;
  readonly panesSource: Source<PanesState>;
  readonly viewModeSource: Source<WorkbenchViewMode>;
  /** One item's content; the same source for the same session and id. */
  itemSource(sessionId: SessionId, id: ItemId): Source<Item | undefined>;
}
