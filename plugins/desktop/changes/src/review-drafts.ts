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
  // UI slots remain stable during typing. Each durable edit has a new key, so a
  // second window can only retire the version it actually observed.
  private readonly versions = new Map<string, string>();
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
            try {
              run(tx.objectStore("drafts"));
            } catch (error) {
              tx.abort();
              reject(error);
              return;
            }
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
      const index = store.index("session");
      const request = index.getAll(sessionId);
      const keys = index.getAllKeys(sessionId);
      keys.onsuccess = () => {
        if (this.loading.get(sessionId) !== edited) return;
        this.loading.delete(sessionId);
        const next = new Map(this.source.getSnapshot());
        const known = new Set(this.versions.values());
        for (const [index, row] of request.result.entries()) {
          const parsed = savedDraft.safeParse(row);
          if (!parsed.success) {
            this.onError(parsed.error);
            continue;
          }
          const version = keys.result[index];
          if (typeof version !== "string" || known.has(version) || edited.has(version)) continue;
          const location = draftKey(parsed.data);
          const slot = next.has(location) ? `copy:${version}` : location;
          this.versions.set(slot, version);
          next.set(slot, parsed.data);
        }
        this.source.set(next);
      };
    });
  }

  set(draft: ReviewDraft, slot = draftKey(draft)) {
    const previous = this.versions.get(slot);
    if (previous) this.loading.get(draft.sessionId)?.add(previous);
    const next = new Map(this.source.getSnapshot());
    const version = draft.text ? crypto.randomUUID() : undefined;
    if (version) {
      this.versions.set(slot, version);
      next.set(slot, draft);
    } else {
      this.versions.delete(slot);
      next.delete(slot);
    }
    this.source.set(next);
    if (!previous && !version) return;
    this.transaction("readwrite", (store) => {
      if (version) store.add(draft, version);
      if (previous) store.delete(previous);
    });
  }

  /** Until confirmation the exact transferred revision remains recoverable on disk. */
  transfer(draft: ReviewDraft, slot = draftKey(draft)) {
    const version = this.versions.get(slot);
    if (version) this.loading.get(draft.sessionId)?.add(version);
    this.versions.delete(slot);
    const next = new Map(this.source.getSnapshot());
    next.delete(slot);
    this.source.set(next);
    return () => {
      if (version)
        this.transaction("readwrite", (store) => {
          store.delete(version);
        });
    };
  }

  remove(sessionId: SessionId, turns?: ReadonlySet<TurnId>) {
    this.hydrated.delete(sessionId);
    const reload = this.loading.delete(sessionId) && turns !== undefined;
    const next = new Map(this.source.getSnapshot());
    for (const [key, draft] of next) {
      if (draft.sessionId === sessionId && (!turns || turns.has(draft.turnId))) {
        next.delete(key);
        this.versions.delete(key);
      }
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
    this.versions.clear();
    this.hydrated.clear();
    this.loading.clear();
    void this.database?.then((db) => db.close(), this.onError);
  }
}
