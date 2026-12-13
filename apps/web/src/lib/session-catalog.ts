import { isId, type SessionId } from "@sokami/contracts";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { DraftKey } from "../drafts.ts";

function compare(a: SessionSummary, b: SessionSummary): number {
  if (a.archivedAt !== undefined || b.archivedAt !== undefined) {
    if (a.archivedAt === undefined) return -1;
    if (b.archivedAt === undefined) return 1;
    if (a.archivedAt !== b.archivedAt) return b.archivedAt - a.archivedAt;
  } else if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
  return b.lastActivityAt - a.lastActivityAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/** Apply changes immediately and replay the latest per ID over an outstanding list response. */
export class SessionCatalog {
  current: SessionSummary[] = [];
  private changes: Map<SessionId, SessionSummary | null> | null = null;

  begin() {
    this.changes = new Map();
  }

  get syncing(): boolean {
    return this.changes !== null;
  }

  cancel() {
    this.changes = null;
  }

  replace(snapshot: readonly SessionSummary[]) {
    const list = new Map(snapshot.map((session) => [session.id, session]));
    for (const [id, change] of this.changes ?? []) {
      if (change) list.set(id, change);
      else list.delete(id);
    }
    this.cancel();
    this.current = [...list.values()].sort(compare);
    return this.current;
  }

  update(session: SessionSummary) {
    this.changes?.set(session.id, session);
    this.current = [...this.current.filter((s) => s.id !== session.id), session].sort(compare);
    return this.current;
  }

  remove(id: SessionId) {
    this.changes?.set(id, null);
    this.current = this.current.filter((s) => s.id !== id);
    return this.current;
  }
}

/** An explicitly opened archive is valid only for the lifetime of this page. */
export function resumeSession(
  sessions: readonly SessionSummary[],
  current: SessionId | null,
  viewingArchive: boolean,
  inDraft: boolean,
  lastVisit?: DraftKey,
): SessionId | null {
  if (inDraft) return null;
  if (current !== null) {
    if (sessions.some((s) => s.id === current && (viewingArchive || s.archivedAt === undefined))) return current;
  } else if (lastVisit) {
    if (lastVisit.startsWith("new:")) return null;
    const saved = sessions.find((s) => s.id === lastVisit && s.archivedAt === undefined);
    if (saved) return saved.id;
  }
  return sessions.find((s) => s.archivedAt === undefined)?.id ?? null;
}

/** Navigation is local to this browser. Never store credentials or message content in the pointer. */
export function sessionVisits(origin: string, storage: () => Pick<Storage, "getItem" | "setItem">) {
  const key = `sokami.web.lastVisit:${origin}`;
  return {
    read(): DraftKey | undefined {
      try {
        const value = storage().getItem(key);
        if (isId("ses", value)) return value;
        if (value === "new:" || (value?.startsWith("new:") && isId("prj", value.slice(4))))
          return `new:${value.slice(4)}`;
      } catch {
        // Storage can be disabled, in which case the live selection still works.
      }
      return undefined;
    },
    save(place: DraftKey) {
      try {
        storage().setItem(key, place);
      } catch {
        // A rejected preference write must not prevent navigation.
      }
    },
  };
}
