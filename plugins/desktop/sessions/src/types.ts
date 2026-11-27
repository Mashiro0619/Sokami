// The public types of the desktop plugin `sessions`: the client other desktop plugins use as ctx.sessions.

import type { ItemId, ProjectId, SessionId, TurnId } from "@sokami/contracts";
import type {
  CompactionEntry,
  ForkCut,
  Item,
  SessionContent,
  SessionMarker,
  SessionSummary,
  Turn,
} from "@sokami/host-sessions/protocol";
import type { RpcError } from "@sokami/rpc";
import type { Source } from "@sokami/store";

/** What is open: a session, or the "new session" place of a project or of no project. */
export type Target = { kind: "session"; sessionId: SessionId } | { kind: "new"; projectId: ProjectId | null };

/** Whether the list has been read. `ready` is never left again. */
export type ListStatus = "loading" | "ready" | "error";

/** A turn of the protocol plus the two things the interface works out. */
export type TurnView = Turn & {
  /** Another turn's `retryOf` points at this one. */
  readonly superseded: boolean;
  /** The turn's items in the order they were produced. */
  readonly itemIds: readonly ItemId[];
};

/** Where a forked session came from: the source session, the turn and the cut, and how many turns were copied. */
export type ForkOrigin = NonNullable<SessionContent["forkedFrom"]>;

/** The content of the current session as the interface holds it. */
export interface SessionView {
  readonly sessionId: SessionId;
  /** `loading`: subscribed and nothing to show yet. `ready` also while a cached copy is being refreshed. */
  readonly status: "loading" | "ready" | "error";
  /** The error of the failed subscription; only with `error`. */
  readonly error: RpcError | null;
  /** The session event the content corresponds to. */
  readonly seq: number;
  readonly turns: readonly TurnView[];
  /** Compaction checkpoints in this session, when any exist. */
  readonly compactions?: readonly CompactionEntry[];
  /** Coalesced model/reasoning/protocol and permission-mode switch markers, when any exist. */
  readonly markers?: readonly SessionMarker[];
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
  /** The sessions whose reply finished while they were not open. */
  readonly unread: readonly SessionId[];
}

export interface CurrentState {
  /** `null` until the last opened session has been restored. */
  readonly current: Target | null;
  /** The content of the current session; `null` at a "new session" place. */
  readonly view: SessionView | null;
}

/**
 * `ctx.sessions`: the mirror of the Host's sessions, what is open, and the content of the open session. It
 * changes only when a response or a notification arrives. Write methods reject with an `RpcError`.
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
  /** Makes the session the current place and subscribes to it. Nothing happens when it already is. */
  open(sessionId: SessionId): void;
  /** Goes to a "new session" place. */
  openNew(projectId: ProjectId | null): void;

  readonly view: SessionView | null;
  /** An item of a session whose content is held. Item ids are unique within one session only. */
  getItem(sessionId: SessionId, id: ItemId): Item | undefined;
  /** Subscribes to the current session again, after a failure. */
  resubscribe(): void;

  rename(id: SessionId, title: string): Promise<void>;
  remove(id: SessionId): Promise<void>;
  /**
   * Forks the session at one of its turns. Resolves with the id of the new session once it is in the list;
   * the current place stays where it is.
   */
  fork(id: SessionId, turnId: TurnId, cut: ForkCut): Promise<SessionId>;

  readonly listSource: Source<readonly SessionSummary[]>;
  readonly listStateSource: Source<ListState>;
  readonly currentSource: Source<CurrentState>;
  /** One item's content; the same source for the same session and id. */
  itemSource(sessionId: SessionId, id: ItemId): Source<Item | undefined>;
}
