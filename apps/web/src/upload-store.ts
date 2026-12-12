import type { ResourceId } from "@sokami/contracts";
import type { DraftKey } from "./drafts.ts";

export interface StoredUpload {
  id: string;
  key: DraftKey;
  file: File;
  staged?: { id: ResourceId; at: number };
}

export interface UploadStore {
  list(): Promise<StoredUpload[]>;
  put(row: StoredUpload): Promise<void>;
  remove(id: string): Promise<void>;
}

/** IndexedDB structured cloning stores File objects without base64 or localStorage's small text quota. */
export function browserUploadStore(origin: string): UploadStore | null {
  if (typeof window === "undefined") return null;
  let tail = Promise.resolve();
  function run<T>(access: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const result = tail.then(
      () =>
        new Promise<T>((resolve, reject) => {
          const open = window.indexedDB.open(`sokami.web.uploads:${origin}`, 1);
          open.onupgradeneeded = () => open.result.createObjectStore("files", { keyPath: "id" });
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            try {
              const transaction = db.transaction("files", access);
              const request = action(transaction.objectStore("files"));
              transaction.oncomplete = () => resolve(request.result);
              transaction.onabort = () => reject(transaction.error ?? request.error);
            } catch (error) {
              reject(error);
            } finally {
              db.close();
            }
          };
        }),
    );
    // A failed transaction does not prevent the user from removing a file to reclaim storage.
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  return {
    async list() {
      const values: unknown[] = await run("readonly", (store) => store.getAll());
      return values.filter((raw): raw is StoredUpload => {
        const row = raw as Partial<StoredUpload> | null;
        return (
          !!row &&
          typeof row.id === "string" &&
          typeof row.key === "string" &&
          (row.key.startsWith("new:") || row.key.startsWith("ses_")) &&
          row.file instanceof File &&
          (row.staged === undefined || (typeof row.staged?.id === "string" && Number.isFinite(row.staged.at)))
        );
      });
    },
    async put(row) {
      await run("readwrite", (store) => store.put(row));
    },
    async remove(id) {
      await run("readwrite", (store) => store.delete(id));
    },
  };
}
