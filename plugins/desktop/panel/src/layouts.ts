// Window-local panel layouts. Live windows never share a slot. A crashed renderer releases its Web Lock automatically.
import { isId, type ProjectId, type SessionId } from "@sokami/contracts";
import { z } from "zod";
import {
  type PersistedPanelLayout,
  type PersistedPanelTab,
  type PersistedScopeLayout,
  persistedScopeSchema,
} from "./settings.ts";
import type { PanelScopeId } from "./types.ts";

const storedRow = z.strictObject({ id: z.string().min(1).max(128), layout: persistedScopeSchema });
const preferredSlotKey = "sokami.panel.window";

export async function claimSlot(locks: Pick<LockManager, "request">, released: Promise<void>, preferred?: number) {
  const available = async (slot: number) => {
    const acquired = Promise.withResolvers<boolean>();
    void locks
      .request(`sokami.panel.window:${slot}`, { ifAvailable: true }, (lock) => {
        acquired.resolve(Boolean(lock));
        if (lock) return released;
      })
      .catch(acquired.reject);
    return acquired.promise;
  };
  if (preferred !== undefined && Number.isSafeInteger(preferred) && preferred >= 0 && (await available(preferred)))
    return preferred;
  // A renderer reload can overlap plugin teardown. Re-check a previously busy slot in this pass.
  for (let slot = 0; ; slot++) if (await available(slot)) return slot;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("sokami-panel-layouts", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("scopes");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function completed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("Could not commit panel layout"));
  });
}

export function splitLegacyLayout(
  legacy: PersistedPanelLayout,
  resolve: (projectId: ProjectId | null, sessionId: SessionId) => PanelScopeId | null,
): PersistedPanelLayout {
  const groups: Record<string, { tabs: PersistedPanelTab[]; active: PersistedScopeLayout["active"] }> = {};
  for (const [id, group] of Object.entries(legacy)) {
    if (id !== "global" && !isId("prj", id)) continue;
    for (const tab of group.tabs) {
      const sessionId = tab.params.sessionId;
      // A missing or moved session is never evidence that its file belongs in the main project.
      const target =
        sessionId == null ? id : isId("ses", sessionId) ? resolve(id === "global" ? null : id, sessionId) : null;
      if (target === null) continue;
      groups[target] ??= { tabs: [], active: null };
      const next = groups[target];
      next.tabs.push(tab);
      if (group.active?.kind === tab.kind && group.active.key === tab.key) next.active = group.active;
    }
  }
  return groups;
}

/** Migrate the former session-scoped editor keys without touching the file path or the original RPC binding.
 * The panel model merges matching keys during hydration, preferring tabs already opened in this window. */
export function normalizeWorktreeEditors(scopeId: string, layout: PersistedScopeLayout): PersistedScopeLayout {
  const [project, tree, extra] = scopeId.split(":");
  if (!isId("prj", project) || !isId("wkt", tree) || extra !== undefined) return layout;
  let active = layout.active;
  const tabs = layout.tabs.map((tab) => {
    const { sessionId, projectId, relPath } = tab.params;
    if (tab.kind !== "files.editor" || projectId !== project || !isId("ses", sessionId) || typeof relPath !== "string")
      return tab;
    const path = relPath.replaceAll("\\", "/");
    if (tab.key !== `ses:${sessionId}\0${path}`) return tab;
    const key = `${scopeId}\0${path}`;
    if (active?.kind === tab.kind && active.key === tab.key) active = { kind: tab.kind, key };
    return { ...tab, key };
  });
  return { tabs, active };
}

export class WindowLayouts {
  private readonly release = Promise.withResolvers<void>();
  private readonly pending = new Set<Promise<void>>();
  private readonly queued = new Map<string, PersistedScopeLayout | null>();
  private readonly ready: Promise<{ db: IDBDatabase; slot: number }>;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushDeferred: PromiseWithResolvers<void> | null = null;
  private disposed = false;

  constructor() {
    this.ready = this.connect();
    // Registration starts before Host settings arrive. load() surfaces the error to the plugin.
    void this.ready.catch(() => {});
  }
  private async connect() {
    const preferred = sessionStorage.getItem(preferredSlotKey);
    const slot = await claimSlot(
      navigator.locks,
      this.release.promise,
      preferred === null ? undefined : Number(preferred),
    );
    sessionStorage.setItem(preferredSlotKey, String(slot));
    return { db: await openDatabase(), slot };
  }
  async load(legacy: () => Promise<PersistedPanelLayout | null>): Promise<PersistedPanelLayout> {
    const { db, slot } = await this.ready;
    const tx = db.transaction("scopes", "readonly");
    const store = tx.objectStore("scopes");
    const imported = store.get("imported");
    const records = store.getAll(IDBKeyRange.bound([slot, ""], [slot, "\uffff"]));
    await completed(tx);
    const out: Record<string, PersistedScopeLayout> = {};
    for (const value of records.result) {
      const row = storedRow.safeParse(value);
      if (row.success) out[row.data.id] = normalizeWorktreeEditors(row.data.id, row.data.layout);
    }
    if (slot === 0 && !imported.result) {
      // Never hold a database transaction open across a network read. Retry an unavailable legacy
      // source at the next launch without touching existing local layouts.
      const saved = await legacy();
      if (saved === null) return out;
      const migrate = db.transaction("scopes", "readwrite");
      const target = migrate.objectStore("scopes");
      for (const [id, layout] of Object.entries(saved)) {
        if (out[id]) continue;
        out[id] = normalizeWorktreeEditors(id, layout);
        target.put({ id, layout: out[id] }, [slot, id]);
      }
      target.put(true, "imported");
      await completed(migrate);
    }
    return out;
  }
  private flushQueued(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const deferred = this.flushDeferred;
    this.flushDeferred = null;
    if (this.queued.size === 0) {
      deferred?.resolve();
      return Promise.resolve();
    }
    const batch = [...this.queued.entries()];
    this.queued.clear();
    const task = this.ready
      .then(async ({ db, slot }) => {
        const tx = db.transaction("scopes", "readwrite");
        const store = tx.objectStore("scopes");
        for (const [id, layout] of batch) {
          if (layout) store.put({ id, layout }, [slot, id]);
          else store.delete([slot, id]);
        }
        await completed(tx);
      })
      .then(
        () => deferred?.resolve(),
        (error) => {
          deferred?.reject(error);
          throw error;
        },
      );
    this.pending.add(task);
    return task.finally(() => this.pending.delete(task));
  }
  save(id: string, layout: PersistedScopeLayout | null) {
    this.queued.set(id, layout);
    if (this.disposed) return this.flushQueued();
    if (this.flushDeferred === null) {
      this.flushDeferred = Promise.withResolvers<void>();
    }
    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        void this.flushQueued().catch(() => {});
      }, 100);
    }
    return this.flushDeferred.promise;
  }
  flush(): Promise<void> {
    return this.flushQueued();
  }
  dispose() {
    this.disposed = true;
    void this.flushQueued().catch(() => {});
    void Promise.allSettled(this.pending).then(() => {
      void this.ready.then(({ db }) => db.close()).catch(() => {});
      this.release.resolve();
    });
  }
}
