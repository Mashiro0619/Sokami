// Debounced `chokidar` auto-HMR file watcher for enabled `kind: "link"` development plugins.

import { basename, relative } from "node:path";
import chokidar, { type FSWatcher } from "chokidar";

const WATCHED_EXTS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs", ".jsx", ".css", ".json"]);
const IGNORED_DIRS = new Set(["node_modules", ".git", ".compiled", ".backups", "dist", "out"]);
const DEFAULT_DEBOUNCE_MS = 350;

export interface LinkPluginWatcherOptions {
  readonly debounceMs?: number;
  readonly onReload: (pluginId: string) => Promise<void>;
  readonly logger: {
    info?(msg: string, fields?: Record<string, unknown>): void;
    warn(msg: string, fields?: Record<string, unknown>): void;
  };
}

/** Checks ignored directory segments strictly relative to the watched plugin root (never ancestor dirs!). */
export function shouldIgnorePluginWatchPath(rootDir: string, filePath: string): boolean {
  const rel = relative(rootDir, filePath).replaceAll("\\", "/");
  if (rel === "" || rel === ".") return false;
  if (rel.startsWith("../") || rel === "..") return true;
  for (const seg of rel.split("/")) {
    if (IGNORED_DIRS.has(seg)) return true;
  }
  return false;
}

function isRelevantSourceFile(filePath: string): boolean {
  const name = basename(filePath).toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot === -1) return false;
  return WATCHED_EXTS.has(name.slice(dot));
}

/** Manages debounced `chokidar` file watchers for local linked development plugins (`kind: "link"`). */
export class LinkPluginWatcher {
  private readonly watchers = new Map<string, { readonly dir: string; readonly watcher: FSWatcher }>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly debounceMs: number;
  private readonly onReload: (pluginId: string) => Promise<void>;
  private readonly logger: LinkPluginWatcherOptions["logger"];
  private disposed = false;

  constructor(options: LinkPluginWatcherOptions) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.onReload = options.onReload;
    this.logger = options.logger;
  }

  /** Starts or updates auto-HMR watching for `pluginId` at `dir`. */
  watch(pluginId: string, dir: string): void {
    if (this.disposed) return;
    const existing = this.watchers.get(pluginId);
    if (existing !== undefined) {
      if (existing.dir === dir) return;
      void this.unwatch(pluginId);
    }

    const watcher = chokidar.watch(dir, {
      ignored: (candidate: string) => shouldIgnorePluginWatchPath(dir, candidate),
      ignoreInitial: true,
      persistent: false,
      depth: 8,
    });

    const scheduleReload = (changedPath: string): void => {
      if (this.disposed || !isRelevantSourceFile(changedPath)) return;
      const prevTimer = this.timers.get(pluginId);
      if (prevTimer !== undefined) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        this.timers.delete(pluginId);
        if (this.disposed) return;
        this.logger.info?.("auto-reloading linked external plugin after source change", {
          id: pluginId,
          file: basename(changedPath),
        });
        void this.onReload(pluginId).catch((error: unknown) => {
          this.logger.warn("auto-HMR reload failed for linked external plugin", {
            id: pluginId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }, this.debounceMs);
      timer.unref?.();
      this.timers.set(pluginId, timer);
    };

    watcher.on("change", scheduleReload);
    watcher.on("add", scheduleReload);
    watcher.on("unlink", scheduleReload);
    watcher.on("error", (error) => {
      this.logger.warn("linked plugin watcher error", {
        id: pluginId,
        error: error instanceof Error ? error.message : String(error),
      });
    });

    this.watchers.set(pluginId, { dir, watcher });
  }

  /** Stops watching `pluginId` and clears any pending debounced reload. */
  async unwatch(pluginId: string): Promise<void> {
    const timer = this.timers.get(pluginId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(pluginId);
    }
    const entry = this.watchers.get(pluginId);
    if (entry === undefined) return;
    this.watchers.delete(pluginId);
    try {
      await entry.watcher.close();
    } catch {
      // Ignore watcher close errors during shutdown.
    }
  }

  /** Stops all active linked-plugin watchers. */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    const all = [...this.watchers.values()];
    this.watchers.clear();
    await Promise.allSettled(all.map((entry) => entry.watcher.close()));
  }

  get watchedCount(): number {
    return this.watchers.size;
  }
}
