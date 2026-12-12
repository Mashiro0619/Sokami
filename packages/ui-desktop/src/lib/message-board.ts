// Shared by the desktop and remote message boards. Sequence numbers are per board, ascending and immutable.
interface Board {
  readonly team: { readonly id: string };
  readonly messages: readonly { readonly seq: number }[];
  readonly hasMoreMessages?: boolean;
}
export const BOARD_PAGE_SIZE = 32;

/** Refresh metadata on a tail read. A history reply owns only rows before its requested boundary. */
export function mergeBoard<T extends Board>(current: T | null, next: T | null, beforeSeq?: number): T | null {
  if (beforeSeq !== undefined) {
    if (!next || !current || current.team.id !== next.team.id || current.messages[0]?.seq !== beforeSeq) return current;
    const older = next.messages.filter((message) => message.seq < beforeSeq);
    return {
      ...current,
      messages: [...older, ...current.messages],
      hasMoreMessages: older.length > 0 && !!next.hasMoreMessages,
    };
  }
  if (!current || !next || current.team.id !== next.team.id) return next;
  // Background refreshes must not append the entire lifetime of an unopened board to the badge cache.
  if (current.messages.length <= BOARD_PAGE_SIZE && next.messages.length === BOARD_PAGE_SIZE) return next;
  const first = next.messages[0]?.seq;
  const last = current.messages.at(-1)?.seq;
  if (last !== undefined && last === next.messages.at(-1)?.seq && current.messages.length > next.messages.length) {
    return { ...next, messages: current.messages, hasMoreMessages: !!current.hasMoreMessages };
  }
  // After a long disconnection the newest page may not touch the previous window. Keep the
  // continuation cursor reachable instead of silently joining two non-contiguous ranges.
  if (first === undefined || last === undefined || first > last + 1 || first <= (current.messages[0]?.seq ?? 0))
    return next;
  // Deleted messages leave sequence gaps. Locate the overlap by identity, not by row count.
  const cut = first === last + 1 ? current.messages.length : current.messages.findLastIndex((row) => row.seq === first);
  if (cut < 0) return next;
  return {
    ...next,
    messages: [...current.messages.slice(0, cut), ...next.messages],
    hasMoreMessages: !!current.hasMoreMessages,
  };
}

interface Draft {
  readonly text: string;
  readonly requestId: string;
  readonly sending: boolean;
}
const empty: Draft = { text: "", requestId: "", sending: false };
type DraftStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Local to one window and server. Keep the same request ID across ambiguous delivery and reload. */
export function createBoardDrafts(namespace: string, storage: () => DraftStore, onFailure: (error: unknown) => void) {
  const entries = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  const key = (id: string) => `sokami.board.draft:${namespace}:${id}`;
  function read(id: string | null): Draft {
    if (!id) return empty;
    const cached = entries.get(id);
    if (cached) return cached;
    let draft = empty;
    try {
      const text = storage().getItem(key(id));
      if (text) {
        const value = JSON.parse(text);
        if (
          typeof value?.text !== "string" ||
          typeof value?.requestId !== "string" ||
          !value.requestId ||
          value.requestId.length > 128
        )
          throw new Error("Invalid board draft");
        draft = { text: value.text, requestId: value.requestId, sending: false };
      }
    } catch (error) {
      queueMicrotask(() => onFailure(error));
    }
    entries.set(id, draft);
    return draft;
  }
  function write(id: string, draft: Draft) {
    entries.set(id, draft);
    try {
      if (draft.text) storage().setItem(key(id), JSON.stringify({ text: draft.text, requestId: draft.requestId }));
      else storage().removeItem(key(id));
    } catch (error) {
      onFailure(error);
    }
    for (const listener of listeners) listener();
  }
  return {
    read,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    edit(id: string, text: string) {
      if (!text) return write(id, empty);
      const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) =>
        value.toString(16).padStart(2, "0"),
      ).join("");
      write(id, { text, requestId, sending: false });
    },
    async send(id: string, send: (body: string, requestId: string) => Promise<boolean>) {
      const attempt = read(id);
      const body = attempt.text.trim();
      if (!body || attempt.sending) return false;
      const pending = { ...attempt, sending: true };
      write(id, pending);
      let ok = false;
      try {
        ok = await send(body, attempt.requestId);
        return ok;
      } finally {
        if (read(id) === pending) write(id, ok ? empty : attempt);
      }
    },
  };
}
export type BoardDrafts = ReturnType<typeof createBoardDrafts>;

interface Member {
  readonly name: string;
  readonly state: string;
  readonly sessionId: string;
}
interface Session {
  readonly id: string;
  readonly projectId: string | null;
  readonly removedProject?: unknown;
  readonly worktree?: { readonly id: string; readonly path: string; readonly branch: string };
}
export interface BoardWorkspace {
  key: string;
  kind: "worktree" | "project" | "standalone" | "unknown";
  path: string | null;
  branch: string | null;
  names: string[];
}
export function boardWorkspaces(
  members: readonly Member[],
  sessions: readonly Session[],
  projectId: string | null,
  projectPath: string | null,
) {
  const found = new Map<string, Session>();
  const wanted = new Set(members.map((m) => m.sessionId));
  for (const session of sessions) {
    if (wanted.has(session.id)) found.set(session.id, session);
    if (found.size === wanted.size) break;
  }
  const groups = new Map<string, BoardWorkspace>();
  for (const member of members) {
    if (member.state === "killed") continue;
    const session = found.get(member.sessionId);
    const tree = session?.worktree;
    const known = session && !session.removedProject && session.projectId === projectId;
    const kind = !known ? "unknown" : tree ? "worktree" : projectId ? "project" : "standalone";
    const key = known ? (tree?.id ?? projectId ?? member.sessionId) : "unknown";
    const group: BoardWorkspace = groups.get(key) ?? {
      key,
      kind,
      path: known ? (tree?.path ?? projectPath) : null,
      branch: known ? (tree?.branch ?? null) : null,
      names: [],
    };
    group.names.push(member.name);
    groups.set(key, group);
  }
  return [...groups.values()];
}
