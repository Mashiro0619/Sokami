// Unsubmitted review notes are local. Once added to the composer, the versioned message draft owns the quote.
import { isId, type SessionId, type TurnId } from "@sokami/contracts";
import { createStore } from "@sokami/store";
import type { DiffLineSelection } from "@sokami/ui-desktop/composed/diff-view";
import { z } from "zod";

export interface ReviewDraft extends DiffLineSelection {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly path: string;
  readonly display: string;
  readonly text: string;
}
const savedDraft = z.strictObject({
  sessionId: z.custom<SessionId>((id) => isId("ses", id)),
  turnId: z.custom<TurnId>((id) => isId("trn", id)),
  path: z.string().min(1),
  display: z.string(),
  side: z.enum(["old", "new"]),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  lines: z.array(z.string()),
  text: z.string(),
});

export function draftKey(draft: Omit<ReviewDraft, "text" | "display" | "lines">) {
  return JSON.stringify([draft.sessionId, draft.turnId, draft.path, draft.side, draft.startLine, draft.endLine]);
}

function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("sokami-review-drafts", 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("drafts");
      store.createIndex("session", "sessionId");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export class ReviewDrafts {
  readonly source = createStore<ReadonlyMap<string, ReviewDraft>>(new Map());
  private database?: Promise<IDBDatabase>;
  private hydrated = new Set<SessionId>();
  private loading = new Map<SessionId, Set<string>>();
  private onError: (error: unknown) => void;
  constructor(onError: (error: unknown) => void) {
    this.onError = onError;
  }

  private transaction(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void) {
    this.database ??= open();
    void this.database
      .then(
        (db) =>
          new Promise<void>((resolve, reject) => {
            const tx = db.transaction("drafts", mode);
            run(tx.objectStore("drafts"));
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error ?? new Error("Review draft storage failed"));
          }),
      )
      .catch(this.onError);
  }

  load(sessionId: SessionId) {
    if (this.hydrated.has(sessionId)) return;
    this.hydrated.add(sessionId);
    const edited = new Set<string>();
    this.loading.set(sessionId, edited);
    this.transaction("readonly", (store) => {
      const request = store.index("session").getAll(sessionId);
      request.onsuccess = () => {
        if (this.loading.get(sessionId) !== edited) return;
        this.loading.delete(sessionId);
        const next = new Map(this.source.getSnapshot());
        for (const row of request.result) {
          const parsed = savedDraft.safeParse(row);
          if (!parsed.success) {
            this.onError(parsed.error);
            continue;
          }
          const key = draftKey(parsed.data);
          if (!edited.has(key) && !next.has(key)) next.set(key, parsed.data);
        }
        this.source.set(next);
      };
    });
  }

  set(draft: ReviewDraft) {
    const key = draftKey(draft);
    this.loading.get(draft.sessionId)?.add(key);
    const next = new Map(this.source.getSnapshot());
    if (draft.text) next.set(key, draft);
    else next.delete(key);
    this.source.set(next);
    this.transaction("readwrite", (store) => {
      if (draft.text) store.put(draft, key);
      else store.delete(key);
    });
  }

  /** Hide the transferred draft, retaining its disk copy until Host confirms it or the user removes the quote. */
  transfer(draft: ReviewDraft) {
    const key = draftKey(draft);
    const next = new Map(this.source.getSnapshot());
    next.delete(key);
    this.source.set(next);
    return () => {
      if (this.source.getSnapshot().has(key)) return;
      this.transaction("readwrite", (store) => {
        const existing = store.get(key);
        existing.onsuccess = () => {
          if (existing.result?.text === draft.text) store.delete(key);
        };
      });
    };
  }

  remove(sessionId: SessionId, turns?: ReadonlySet<TurnId>) {
    this.hydrated.delete(sessionId);
    const reload = this.loading.delete(sessionId) && turns !== undefined;
    const next = new Map(this.source.getSnapshot());
    for (const [key, draft] of next) {
      if (draft.sessionId === sessionId && (!turns || turns.has(draft.turnId))) next.delete(key);
    }
    this.source.set(next);
    this.transaction("readwrite", (store) => {
      const request = store.index("session").openCursor(sessionId);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (!turns || turns.has(cursor.value.turnId)) cursor.delete();
        cursor.continue();
      };
    });
    if (reload) this.load(sessionId);
  }
  dispose() {
    this.hydrated.clear();
    this.loading.clear();
    void this.database?.then((db) => db.close(), this.onError);
  }
}
