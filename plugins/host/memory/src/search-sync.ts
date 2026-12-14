// A scan belongs to the mounted Markdown root and search database. Only successful writes earn a stamp.
import { type FSWatcher, watch } from "node:fs";
import { opendir } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { isId, type ProjectId, SokamiError } from "@sokami/contracts";
import type { SearchService } from "@sokami/host-search";
import {
  computeMemoryContentHash,
  MEMORY_INDEX_FILENAME,
  memoryFileStamp,
  resolveExistingSafeRoot,
  resolveMemoryRootDir,
  scanMemoryFiles,
} from "./files.ts";
import type { MemoryDocument, MemoryScope } from "./protocol.ts";
import type { MemoryServiceDeps } from "./service.ts";

type Search = Pick<SearchService, "syncMemoryDocument" | "removeMemoryDocument" | "pruneMemoryScope">;
interface Scan {
  readonly lifetime: AbortController;
  pass?: AbortController;
  readers: number;
  result: Promise<number>;
}

export class MemorySearchSync {
  private readonly deps: MemoryServiceDeps;
  private readonly scans = new Map<string, Scan>();
  private readonly stamps = new Map<string, Map<string, string>>();
  private background: Promise<number> | undefined;
  private lifetime = new AbortController();

  constructor(deps: MemoryServiceDeps) {
    this.deps = deps;
  }

  get signal() {
    return this.lifetime.signal;
  }

  reset(dispose = false) {
    this.lifetime.abort();
    for (const scan of this.scans.values()) scan.lifetime.abort();
    this.scans.clear();
    this.stamps.clear();
    this.background = undefined;
    if (!dispose) this.lifetime = new AbortController();
  }

  private records(root: string) {
    const previous = this.stamps.get(root);
    if (previous) return previous;
    const records = new Map<string, string>();
    if (this.stamps.size >= 8) {
      const oldest = this.stamps.keys().next().value;
      if (oldest) this.stamps.delete(oldest);
    }
    this.stamps.set(root, records);
    return records;
  }

  private publish(search: Search, records: Map<string, string>, doc: MemoryDocument, stamp: string) {
    const { filePath: _file, ...input } = doc;
    if (!search.syncMemoryDocument({ ...input, contentHash: computeMemoryContentHash(doc.name, doc.body) })) {
      throw new SokamiError("search.unavailable", `Could not index memory "${doc.slug}". Retry the search.`);
    }
    if (records.size < 16_384 || records.has(doc.slug)) records.set(doc.slug, stamp);
  }

  /** The disk write has already committed. A failed search write stays eligible for the next refresh. */
  changed(root: string, doc: MemoryDocument, deleted = false) {
    this.scans.get(root)?.pass?.abort();
    const search = this.deps.getSearch?.();
    if (!search || this.signal.aborted) return;
    const records = this.records(root);
    records.delete(doc.slug);
    if (deleted) {
      search.removeMemoryDocument(doc.scope, doc.projectId, doc.slug);
      return;
    }
    try {
      this.publish(search, records, doc, memoryFileStamp(doc.filePath));
    } catch (error) {
      this.deps.warn("memory saved but index refresh failed", { slug: doc.slug, error: String(error) });
    }
  }

  async scope(scope: MemoryScope, projectId: ProjectId | null, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    this.signal.throwIfAborted();
    const search = this.deps.getSearch?.();
    const data = this.deps.getDataDir();
    if (!search || !data) throw new SokamiError("search.unavailable", "Memory source is unavailable");
    const project = scope === "global" ? null : projectId;
    const root = resolveMemoryRootDir(data, scope, project);
    let scan = this.scans.get(root);
    if (!scan || scan.lifetime.signal.aborted) {
      const current: Scan = { lifetime: new AbortController(), readers: 0, result: Promise.resolve(0) };
      this.scans.set(root, current);
      current.result = this.refresh(current, search, data, root, scope, project).finally(() => {
        if (this.scans.get(root) === current) this.scans.delete(root);
      });
      scan = current;
    }
    scan.readers++;
    let cancel: (() => void) | undefined;
    try {
      if (!signal) return await scan.result;
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
      });
      return await Promise.race([scan.result, cancelled]);
    } finally {
      if (cancel) signal?.removeEventListener("abort", cancel);
      if (--scan.readers === 0) scan.lifetime.abort();
    }
  }

  private async refresh(
    job: Scan,
    search: Search,
    data: string,
    root: string,
    scope: MemoryScope,
    projectId: ProjectId | null,
  ) {
    const records = this.records(root);
    let synced = 0;
    // A write can add a topic after enumeration, or replace an in-flight read. Restart
    // only that pass; previously acknowledged stamps prevent duplicate publication.
    for (let attempt = 0; attempt < 4; attempt++) {
      job.lifetime.signal.throwIfAborted();
      const pass = new AbortController();
      job.pass = pass;
      const signal = AbortSignal.any([job.lifetime.signal, pass.signal]);
      let watcher: FSWatcher | undefined;
      const real = resolveExistingSafeRoot(root, data);
      try {
        if (real) {
          try {
            watcher = watch(real, { persistent: false }, (_, name) => {
              const file = name?.toLowerCase();
              if (!file || (file.endsWith(".md") && file !== MEMORY_INDEX_FILENAME.toLowerCase())) pass.abort();
            });
            watcher.on("error", () => pass.abort());
          } catch {
            // Every query also scans current file identities, including on filesystems without watchers.
          }
        }
        const { activeSlugs } = await scanMemoryFiles(root, scope, projectId, data, undefined, {
          signal,
          skip: (slug, stamp) => records.get(slug) === stamp,
          visit: (doc, stamp) => {
            this.publish(search, records, doc, stamp);
            synced++;
          },
        });
        signal.throwIfAborted();
        await search.pruneMemoryScope(scope, projectId, activeSlugs, signal);
        signal.throwIfAborted();
        for (const slug of records.keys()) if (!activeSlugs.has(slug)) records.delete(slug);
        return synced;
      } catch (error) {
        job.lifetime.signal.throwIfAborted();
        if (!pass.signal.aborted) throw error;
      } finally {
        watcher?.close();
      }
    }
    throw new SokamiError("search.unavailable", "Memory files kept changing. Retry the search.");
  }

  all(): Promise<number> {
    if (this.background) return this.background;
    const scheduler = this.deps.getScheduler?.();
    const run =
      scheduler !== undefined
        ? scheduler.runBackground("memory-sync", (bgSignal) => this.backfill(bgSignal), { signal: this.signal })
        : this.backfill(this.signal);
    const current = run.finally(() => {
      if (this.background === current) this.background = undefined;
    });
    this.background = current;
    return current;
  }

  private async yieldBackground(signal: AbortSignal): Promise<void> {
    const scheduler = this.deps.getScheduler?.();
    if (scheduler !== undefined) {
      await scheduler.yieldForForeground(signal);
      return;
    }
    await yieldToHost();
    signal.throwIfAborted();
  }

  private async backfill(signal: AbortSignal) {
    await this.yieldBackground(signal);
    signal.throwIfAborted();
    const data = this.deps.getDataDir();
    if (!data || !this.deps.getSearch?.()) return 0;
    let synced = 0;
    const visit = async (scope: MemoryScope, projectId: ProjectId | null) => {
      await this.yieldBackground(signal);
      signal.throwIfAborted();
      try {
        synced += await this.scope(scope, projectId, signal);
      } catch (error) {
        signal.throwIfAborted();
        this.deps.warn("memory scope refresh failed; next query will retry", {
          scope,
          projectId,
          error: String(error),
        });
      }
    };
    await visit("global", null);
    const projects = resolveExistingSafeRoot(join(data, "projects"), data);
    if (projects) {
      for await (const entry of await opendir(projects)) {
        signal.throwIfAborted();
        if (entry.isDirectory() && isId("prj", entry.name)) await visit("project", entry.name);
      }
    }
    return synced;
  }
}
