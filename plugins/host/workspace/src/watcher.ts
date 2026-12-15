// Shallow per-directory chokidar watcher manager (`depth: 0` only, batched 120ms notifications, strict cleanup).

import { dirname, isAbsolute, relative } from "node:path";
import type { ProjectId, SessionId } from "@sokami/contracts";
import chokidar from "chokidar";
import { type WorkspaceChangedNotification, WorkspaceLimits } from "./protocol.ts";

export interface WatchManagerOptions {
  readonly debounceMs?: number;
  readonly maxDirsPerProject?: number;
  onChanged(notification: WorkspaceChangedNotification): void;
  onNamesChanged?(root: string, change?: { readonly added?: string; readonly removed?: string }): void;
  onFailed?(notification: { projectId: ProjectId | null; sessionId?: SessionId; relPath: string }): void;
  logWarn(message: string, fields?: Record<string, unknown>): void;
}

interface DirectoryWatch {
  readonly ready: Promise<boolean>;
  close(): Promise<void>;
}

interface ProjectWatchState {
  readonly scopeKey: string;
  readonly projectId: ProjectId | null;
  readonly sessionId?: SessionId;
  readonly root: string;
  readonly watchers: Map<string, DirectoryWatch>;
  readonly requested: Map<string, Set<string>>;
  readonly pendingDirs: Set<string>;
  readonly pendingPaths: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
}

export function workspaceWatchScopeKey(projectId: ProjectId | null, sessionId?: SessionId): string {
  return sessionId !== undefined ? `ses:${sessionId}` : (projectId ?? "none");
}

function normalizeRelDir(relPath: string): string {
  const clean = relPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  return clean === "." ? "" : clean;
}

export function createWatchManager(options: WatchManagerOptions) {
  const debounceMs = options.debounceMs ?? 120;
  const maxDirs = options.maxDirsPerProject ?? WorkspaceLimits.maxWatchedDirsPerProject;
  const projects = new Map<string, ProjectWatchState>();
  // An owner can disconnect and recreate the scope before the previous Chokidar handles have closed.
  const closing = new Map<string, Set<Promise<void>>>();

  function closeWatch(scopeKey: string, watch: DirectoryWatch) {
    const pending = closing.get(scopeKey) ?? new Set<Promise<void>>();
    closing.set(scopeKey, pending);
    const done = watch.close().finally(() => {
      pending.delete(done);
      if (!pending.size) closing.delete(scopeKey);
    });
    pending.add(done);
  }

  function getOrCreate(
    scopeKey: string,
    projectId: ProjectId | null,
    sessionId: SessionId | undefined,
    root: string,
  ): ProjectWatchState {
    let state = projects.get(scopeKey);
    if (state !== undefined && state.root !== root) {
      // Project or worktree was relocated: tear down watchers attached to the previous root cleanly.
      if (state.timer !== null) clearTimeout(state.timer);
      for (const oldWatcher of state.watchers.values()) closeWatch(scopeKey, oldWatcher);
      projects.delete(scopeKey);
      state = undefined;
    }
    if (state === undefined) {
      state = {
        scopeKey,
        projectId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        root,
        watchers: new Map(),
        requested: new Map(),
        pendingDirs: new Set(),
        pendingPaths: new Set(),
        timer: null,
      };
      projects.set(scopeKey, state);
    }
    return state;
  }

  function scheduleEmit(state: ProjectWatchState, dirRel: string, changedPath: string): void {
    state.pendingDirs.add(dirRel);
    const rel = relative(state.root, changedPath).replaceAll("\\", "/");
    const inside =
      rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.split("/").includes("..");
    if (inside) {
      state.pendingPaths.add(rel);
      const parent = normalizeRelDir(dirname(rel));
      state.pendingDirs.add(parent);
    }
    if (state.timer !== null) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (state.pendingDirs.size === 0 && state.pendingPaths.size === 0) return;
      const dirs = Array.from(state.pendingDirs);
      const paths = Array.from(state.pendingPaths);
      state.pendingDirs.clear();
      state.pendingPaths.clear();
      options.onChanged({
        projectId: state.projectId,
        ...(state.sessionId !== undefined ? { sessionId: state.sessionId } : {}),
        dirs,
        paths,
      });
    }, debounceMs);
    state.timer.unref?.();
  }

  // Allocate by priority rank across windows. Never leave clients believing an evicted
  // watch is live, or silently re-admit it later without a new acknowledgement.
  function shareBudget(state: ProjectWatchState) {
    const retained = new Set<string>();
    const requests = Array.from(state.requested.values(), (paths) => {
      if (paths.has("")) retained.add("");
      return [...paths].filter((path) => path !== "");
    });
    for (let rank = 0; rank < maxDirs && retained.size < maxDirs; rank++) {
      let more = false;
      for (const paths of requests) {
        const path = paths[rank];
        if (path === undefined) continue;
        more = true;
        retained.add(path);
        if (retained.size >= maxDirs) break;
      }
      if (!more) break;
    }
    const revoked = new Set<string>();
    for (const [owner, paths] of state.requested) {
      for (const key of paths) {
        if (retained.has(key)) continue;
        paths.delete(key);
        if (state.watchers.has(key)) revoked.add(key);
      }
      if (!paths.size) state.requested.delete(owner);
    }
    for (const relPath of revoked)
      options.onFailed?.({
        projectId: state.projectId,
        ...(state.sessionId ? { sessionId: state.sessionId } : {}),
        relPath,
      });
  }

  // One physical subscription per admitted directory, shared by all interested windows.
  function releaseUnused(state: ProjectWatchState): void {
    const retained = new Set<string>();
    for (const requested of state.requested.values()) for (const path of requested) retained.add(path);
    for (const [key, watch] of state.watchers) {
      if (retained.has(key)) continue;
      state.watchers.delete(key);
      closeWatch(state.scopeKey, watch);
    }
    if (state.requested.size === 0 && projects.get(state.scopeKey) === state) {
      if (state.timer !== null) clearTimeout(state.timer);
      projects.delete(state.scopeKey);
    }
  }

  function subscribe(state: ProjectWatchState, key: string, path: string): DirectoryWatch {
    const watcher = chokidar.watch(path, { depth: 0, ignoreInitial: true, persistent: false, awaitWriteFinish: false });
    const started = Promise.withResolvers<boolean>();
    const subscription: DirectoryWatch = {
      ready: started.promise,
      async close() {
        started.resolve(false);
        try {
          await watcher.close();
        } catch (error) {
          options.logWarn("workspace watcher close failed", { relPath: key, error });
        }
      },
    };
    const current = () => projects.get(state.scopeKey) === state && state.watchers.get(key) === subscription;
    const onEvent = (kind: "add" | "addDir" | "change" | "unlink") => (filePath: string) => {
      if (!current()) return;
      const path = relative(state.root, filePath).replaceAll("\\", "/");
      if (/(?:^|\/)(?:\.gitignore|\.ignore|\.rgignore)$/.test(path)) options.onNamesChanged?.(state.root);
      else if (kind === "unlink") options.onNamesChanged?.(state.root, { removed: path });
      else if (kind === "add") options.onNamesChanged?.(state.root, { added: path });
      else if (kind === "addDir") options.onNamesChanged?.(state.root);
      scheduleEmit(state, key, filePath);
    };
    watcher
      .on("add", onEvent("add"))
      .on("change", onEvent("change"))
      .on("unlink", onEvent("unlink"))
      .on("addDir", onEvent("addDir"))
      .on("unlinkDir", onEvent("unlink"));
    watcher.once("ready", () => started.resolve(current()));
    watcher.on("error", (error: unknown) => {
      if (!current()) return;
      state.watchers.delete(key);
      options.logWarn("workspace shallow watcher error", {
        projectId: state.projectId,
        sessionId: state.sessionId,
        relPath: key,
        error,
      });
      closeWatch(state.scopeKey, subscription);
      options.onFailed?.({
        projectId: state.projectId,
        ...(state.sessionId ? { sessionId: state.sessionId } : {}),
        relPath: key,
      });
    });
    return subscription;
  }

  async function watch(
    projectId: ProjectId | null,
    projectRoot: string,
    targets: readonly { relPath: string; absPath: string }[],
    sessionId?: SessionId,
    owner = "internal",
  ): Promise<string[]> {
    const scopeKey = workspaceWatchScopeKey(projectId, sessionId);
    const state = getOrCreate(scopeKey, projectId, sessionId, projectRoot);
    const wanted = new Map<string, string>();
    for (const target of targets) {
      const key = normalizeRelDir(target.relPath);
      if (key === "" || wanted.size < maxDirs) wanted.set(key, target.absPath);
    }
    if (wanted.size > maxDirs) {
      const victim = [...wanted.keys()].reverse().find((key) => key !== "");
      if (victim !== undefined) wanted.delete(victim);
    }
    const desired = new Set(wanted.keys());
    if (desired.size) state.requested.set(owner, desired);
    else state.requested.delete(owner);
    shareBudget(state);
    releaseUnused(state);
    while (closing.has(scopeKey)) await Promise.all(closing.get(scopeKey) ?? []);
    if (projects.get(scopeKey) !== state || state.requested.get(owner) !== desired) return [];
    const accepted = await Promise.all(
      Array.from(wanted, async ([key, path]) => {
        if (!desired.has(key)) return undefined;
        let watch = state.watchers.get(key);
        if (!watch) {
          watch = subscribe(state, key, path);
          state.watchers.set(key, watch);
        }
        return (await watch.ready) && state.watchers.get(key) === watch ? key : undefined;
      }),
    );
    if (projects.get(scopeKey) !== state || state.requested.get(owner) !== desired) return [];
    return accepted.filter((key): key is string => key !== undefined && desired.has(key) && state.watchers.has(key));
  }

  async function unwatch(
    projectId: ProjectId | null,
    relPaths: readonly string[],
    sessionId?: SessionId,
    owner = "internal",
  ): Promise<string[]> {
    const state = projects.get(workspaceWatchScopeKey(projectId, sessionId));
    const desired = state?.requested.get(owner);
    if (!state || !desired) return [];
    for (const raw of relPaths) desired.delete(normalizeRelDir(raw));
    if (!desired.size) state.requested.delete(owner);
    releaseUnused(state);
    await Promise.all(closing.get(state.scopeKey) ?? []);
    return [...desired].filter((key) => state.watchers.has(key));
  }

  async function disconnect(owner: string) {
    const pending: Promise<void>[] = [];
    for (const state of projects.values()) {
      if (!state.requested.delete(owner)) continue;
      releaseUnused(state);
      pending.push(...(closing.get(state.scopeKey) ?? []));
    }
    await Promise.all(pending);
  }

  async function dropScope(scopeKey: string): Promise<void> {
    const state = projects.get(scopeKey);
    if (state) {
      projects.delete(scopeKey);
      if (state.timer !== null) clearTimeout(state.timer);
      for (const watcher of state.watchers.values()) closeWatch(scopeKey, watcher);
    }
    await Promise.all(closing.get(scopeKey) ?? []);
  }

  async function dropProject(projectId: ProjectId): Promise<void> {
    const matching = Array.from(projects.values())
      .filter((state) => state.projectId === projectId)
      .map((state) => state.scopeKey);
    await Promise.all(matching.map((key) => dropScope(key)));
  }

  async function dropSession(sessionId: SessionId): Promise<void> {
    await dropScope(workspaceWatchScopeKey(null, sessionId));
  }

  async function dispose(): Promise<void> {
    const ids = new Set([...projects.keys(), ...closing.keys()]);
    await Promise.all(Array.from(ids, dropScope));
  }

  return { watch, unwatch, disconnect, dropProject, dropSession, dispose };
}

export type WatchManager = ReturnType<typeof createWatchManager>;
