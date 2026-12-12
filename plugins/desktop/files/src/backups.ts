// Renderer-local crash copies. A live window holds its owner lock, so another window never offers its pending edits.
import { isId, type ProjectId, type SessionId, type WorktreeId } from "@sokami/contracts";
import { createStore } from "@sokami/store";
import { z } from "zod";
import type { WorkingCopy } from "./working-copies.ts";

const recordSchema = z
  .strictObject({
    projectId: z.custom<ProjectId>((id) => isId("prj", id)).nullable(),
    sessionId: z.custom<SessionId>((id) => isId("ses", id)).exactOptional(),
    worktreeId: z.custom<WorktreeId>((id) => isId("wkt", id)).exactOptional(),
    path: z.string().min(1),
    relPath: z.string().min(1),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    bom: z.boolean(),
    lineEnding: z.enum(["lf", "crlf"]),
    mtimeMs: z.number().exactOptional(),
    saved: z.string(),
    content: z.string(),
  })
  .refine((row) => row.projectId !== null || row.sessionId !== undefined);
export type BackupRecord = z.output<typeof recordSchema>;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("sokami-work-copies", 2);
    request.onupgradeneeded = (event) => {
      const store =
        event.oldVersion === 0
          ? request.result.createObjectStore("documents")
          : request.transaction?.objectStore("documents");
      store?.createIndex("path", "path");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("documents", mode, { durability: "strict" });
    const request = run(tx.objectStore("documents"));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error ?? new Error("Document backup transaction aborted"));
  });
}

/** Read the index keys without deserializing any potentially large editor buffers. */
function backupPaths(db: IDBDatabase) {
  return new Promise<Map<string, string>>((resolve, reject) => {
    const paths = new Map<string, string>();
    const tx = db.transaction("documents", "readonly");
    const request = tx.objectStore("documents").index("path").openKeyCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (typeof cursor.primaryKey === "string" && typeof cursor.key === "string")
        paths.set(cursor.primaryKey, cursor.key);
      cursor.continue();
    };
    tx.oncomplete = () => resolve(paths);
    tx.onabort = () => reject(tx.error ?? new Error("Could not read recovery paths"));
  });
}

export class DocumentBackups {
  readonly recovery = createStore<BackupRecord | null>(null);
  readonly owner = crypto.randomUUID();
  private readonly claimed = new Map<string, Map<string, string>>();
  private readonly onClaims: (owner: string, paths: string[]) => void;
  private readonly released = Promise.withResolvers<void>();
  private readonly queued = new Map<WorkingCopy, ReturnType<typeof setTimeout>>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly report: (error: unknown) => void;
  private readonly db: Promise<IDBDatabase>;
  private readonly keys: string[] = [];
  private disposed = false;

  constructor(report: (error: unknown) => void, onClaims: (owner: string, paths: string[]) => void) {
    this.onClaims = onClaims;
    this.report = report;
    this.db = openDatabase();
    void this.recover().catch(report);
  }

  private lock(owner: string): Promise<boolean> {
    const ready = Promise.withResolvers<boolean>();
    void navigator.locks
      .request(`sokami.files:${owner}`, { ifAvailable: true }, (lock) => {
        ready.resolve(Boolean(lock));
        if (lock) return this.released.promise;
      })
      .catch(ready.reject);
    return ready.promise;
  }
  private async recover() {
    const db = await this.db;
    if (!(await this.lock(this.owner))) throw new Error("Cannot acquire the editor backup lock");
    const owners = new Map<string, Map<string, string>>();
    const paths = await backupPaths(db);
    for (const [key, path] of paths) {
      const owner = key.slice(0, 36);
      if (owner === this.owner) continue;
      const files = owners.get(owner) ?? new Map<string, string>();
      files.set(key, path);
      owners.set(owner, files);
    }
    for (const [owner, files] of owners) {
      if (!(await this.lock(owner))) continue;
      this.claimed.set(owner, files);
      this.keys.push(...files.keys());
      this.onClaims(owner, [...files.values()]);
    }
    await this.showNext();
  }
  reportClaims() {
    for (const [owner, files] of this.claimed) this.onClaims(owner, [...files.values()]);
  }
  private releaseClaim(key: string) {
    const owner = key.slice(0, 36);
    const files = this.claimed.get(owner);
    if (files?.delete(key)) this.onClaims(owner, [...files.values()]);
  }
  private async showNext() {
    while (this.keys.length && !this.disposed) {
      const key = this.keys[0];
      if (key === undefined) break;
      const result = await transaction(await this.db, "readonly", (store) => store.get(key));
      if (result !== undefined) {
        const row = recordSchema.safeParse(result);
        if (row.success) {
          this.recovery.set(row.data);
          return;
        }
        this.report(row.error);
      } else this.releaseClaim(key);
      this.keys.shift();
    }
    this.recovery.set(null);
  }
  async complete(remove: boolean) {
    const key = this.keys[0];
    if (key === undefined) return;
    if (remove) {
      await transaction(await this.db, "readwrite", (store) => store.delete(key));
      this.releaseClaim(key);
    }
    this.keys.shift();
    await this.showNext();
  }
  private async persist(copy: WorkingCopy) {
    const db = await this.db;
    const key = `${this.owner}/${copy.key}`;
    if (!copy.dirty) {
      await transaction(db, "readwrite", (store) => store.delete(key));
      return;
    }
    if (copy.version.kind !== "file") throw new Error("Missing the editor base version");
    const row: BackupRecord = {
      ...copy.target,
      ...copy.format,
      path: copy.path,
      hash: copy.version.hash,
      ...(copy.mtimeMs !== undefined ? { mtimeMs: copy.mtimeMs } : {}),
      saved: copy.saved.toString(),
      content: copy.doc.toString(),
    };
    await transaction(db, "readwrite", (store) => store.put(row, key));
  }
  private write(copy: WorkingCopy) {
    clearTimeout(this.queued.get(copy));
    this.queued.delete(copy);
    const task = this.persist(copy);
    this.tasks.add(task);
    void task.catch(this.report).finally(() => this.tasks.delete(task));
    return task;
  }
  changed(copy: WorkingCopy) {
    if (!copy.dirty || copy.revision === 1) {
      this.write(copy);
    } else if (!this.queued.has(copy)) {
      // Bound the recovery gap even under continuous typing.
      this.queued.set(
        copy,
        setTimeout(() => this.write(copy), 350),
      );
    }
  }
  async flush() {
    for (const copy of this.queued.keys()) this.write(copy);
    await Promise.all(this.tasks);
  }
  dispose() {
    this.disposed = true;
    void this.flush()
      .catch(this.report)
      .finally(() => {
        this.released.resolve();
        void this.db.then((db) => db.close()).catch(this.report);
      });
  }
}
