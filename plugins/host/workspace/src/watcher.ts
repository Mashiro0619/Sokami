// Shallow per-directory chokidar watcher manager (`depth: 0` only, batched 120ms notifications, strict cleanup).

import { dirname, isAbsolute, relative } from "node:path";
import type { ProjectId, SessionId } from "@sokami/contracts";
import chokidar, { type FSWatcher } from "chokidar";
import { type WorkspaceChangedNotification, WorkspaceLimits } from "./protocol.ts";

export interface WatchManagerOptions {
  readonly debounceMs?: number;
  readonly maxDirsPerProject?: number;
  onChanged(notification: WorkspaceChangedNotification): void;
  logWarn(message: string, fields?: Record<string, unknown>): void;
}

interface ProjectWatchState {
  readonly scopeKey: string;
  readonly projectId: ProjectId | null;
  readonly sessionId?: SessionId;
  readonly root: string;
  readonly watchers: Map<string, FSWatcher>;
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
      for (const oldWatcher of state.watchers.values()) {
        void oldWatcher.close().catch(() => {});
      }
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

  function watch(
    projectId: ProjectId | null,
    projectRoot: string,
    targets: readonly { relPath: string; absPath: string }[],
    sessionId?: SessionId,
  ): string[] {
    const scopeKey = workspaceWatchScopeKey(projectId, sessionId);
    const state = getOrCreate(scopeKey, projectId, sessionId, projectRoot);
    for (const target of targets) {
      const key = normalizeRelDir(target.relPath);
      if (state.watchers.has(key)) continue;
      if (state.watchers.size >= maxDirs) {
        // Evict oldest watched directory (FIFO) to stay strictly bounded on Windows handles.
        const oldest = state.watchers.keys().next().value;
        if (oldest !== undefined) {
          const oldWatcher = state.watchers.get(oldest);
          state.watchers.delete(oldest);
          void oldWatcher?.close().catch(() => {});
        }
      }
      const watcher = chokidar.watch(target.absPath, {
        depth: 0,
        ignoreInitial: true,
        persistent: false,
        awaitWriteFinish: false,
      });
      const onEvent = (filePath: string): void => {
        scheduleEmit(state, key, filePath);
      };
      watcher.on("add", onEvent);
      watcher.on("change", onEvent);
      watcher.on("unlink", onEvent);
      watcher.on("addDir", onEvent);
      watcher.on("unlinkDir", onEvent);
      watcher.on("error", (error: unknown) => {
        options.logWarn("workspace shallow watcher error", { projectId, sessionId, relPath: key, error });
      });
      state.watchers.set(key, watcher);
    }
    return Array.from(state.watchers.keys());
  }

  async function unwatch(
    projectId: ProjectId | null,
    relPaths: readonly string[],
    sessionId?: SessionId,
  ): Promise<string[]> {
    const scopeKey = workspaceWatchScopeKey(projectId, sessionId);
    const state = projects.get(scopeKey);
    if (state === undefined) return [];
    const closing: Promise<void>[] = [];
    for (const raw of relPaths) {
      const key = normalizeRelDir(raw);
      const watcher = state.watchers.get(key);
      if (watcher !== undefined) {
        state.watchers.delete(key);
        closing.push(watcher.close().catch(() => {}));
      }
    }
    await Promise.all(closing);
    if (state.watchers.size === 0) {
      if (state.timer !== null) clearTimeout(state.timer);
      projects.delete(scopeKey);
      return [];
    }
    return Array.from(state.watchers.keys());
  }

  async function dropScope(scopeKey: string): Promise<void> {
    const state = projects.get(scopeKey);
    if (state === undefined) return;
    projects.delete(scopeKey);
    if (state.timer !== null) clearTimeout(state.timer);
    await Promise.all(Array.from(state.watchers.values()).map((watcher) => watcher.close().catch(() => {})));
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
    const ids = Array.from(projects.keys());
    await Promise.all(ids.map((id) => dropScope(id)));
  }

  return { watch, unwatch, dropProject, dropSession, dispose };
}

export type WatchManager = ReturnType<typeof createWatchManager>;
