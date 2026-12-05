// View store of `@sokami/desktop-files`: expanded directories, external change counters, dirty guards, and diagnostics.

import type { ProjectId, SessionId } from "@sokami/contracts";
import { defineStore } from "@sokami/store";
import type { FileDiagnosticItem } from "./types.ts";

export interface PendingClosePrompt {
  readonly tabKey: string;
  readonly projectId: ProjectId | null;
  readonly sessionId?: SessionId;
  readonly relPath: string;
}

export interface EditorDraftBuffer {
  readonly content: string;
  readonly savedText: string;
  readonly baseHash?: string;
}

export interface JumpRequest {
  readonly nonce: number;
  readonly line: number;
  readonly col: number;
}

export interface FilesViewState {
  /** Expanded relative directory paths per workspace scope key (`projectId` or `ses:<sessionId>`). */
  readonly expandedByProject: Readonly<Record<string, readonly string[]>>;
  /** Incremented whenever `workspace/changed` touches a workspace scope or directory. */
  readonly treeRevisionByProject: Readonly<Record<string, number>>;
  /** Per-directory revision counter per scope key so `FileTreeTab` reloads only modified directories. */
  readonly dirRevisionByProject: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** Monotonic revision per `${scopeKey}\0${relPath}` triggered on `workspace/changed` for live editor reload. */
  readonly fileRevision: Readonly<Record<string, number>>;
  /** Set of currently dirty editor tab keys (`${scopeKey}\0${relPath}`). */
  readonly dirtyKeys: Readonly<Record<string, true>>;
  /** Lifted unsaved editor buffers surviving tab unmounts, project switches, and narrow/wide transitions. */
  readonly draftBuffers: Readonly<Record<string, EditorDraftBuffer>>;
  /** FIFO queue of pending dirty-close confirmation requests. */
  readonly pendingCloseQueue: readonly PendingClosePrompt[];
  /** Active dirty-close confirmation request (head of `pendingCloseQueue`). */
  readonly pendingClose: PendingClosePrompt | null;
  /** Incremented when `files.quickOpen` (`Ctrl+P`) requests focus on the search input. */
  readonly searchFocusNonce: number;
  /** Pending cursor jump target per editor tab key. */
  readonly jumpByTabKey: Readonly<Record<string, JumpRequest>>;
  /** Project diagnostics grouped by normalized relative path (populated by `desktop-diagnostics`). */
  readonly diagnosticsByProject: Readonly<Partial<Record<ProjectId, readonly FileDiagnosticItem[]>>>;
}

const DEFAULT_CASE_INSENSITIVE =
  typeof navigator !== "undefined" && (/Win/i.test(navigator.userAgent) || /Win/i.test(navigator.platform ?? ""));

export function fileChangeKey(
  scopeKey: string,
  relPath: string,
  caseInsensitive: boolean = DEFAULT_CASE_INSENSITIVE,
): string {
  const normalized = relPath.replaceAll("\\", "/");
  return `${scopeKey}\0${caseInsensitive ? normalized.toLowerCase() : normalized}`;
}

function omitByPrefix<T>(record: Readonly<Record<string, T>>, prefix: string): Readonly<Record<string, T>> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k.startsWith(prefix)) {
      changed = true;
    } else {
      next[k] = v;
    }
  }
  return changed ? next : record;
}

export interface DiagnosticCounts {
  readonly errors: number;
  readonly warnings: number;
}

/** Aggregates error/warning counts per relative file path and every ancestor directory for tree badges. */
export function aggregateDiagnosticBadges(
  items: readonly FileDiagnosticItem[] | undefined,
): ReadonlyMap<string, DiagnosticCounts> {
  const map = new Map<string, { errors: number; warnings: number }>();
  if (items === undefined || items.length === 0) return map;

  const bump = (key: string, severity: FileDiagnosticItem["severity"]): void => {
    if (severity !== "error" && severity !== "warning") return;
    let bucket = map.get(key);
    if (bucket === undefined) {
      bucket = { errors: 0, warnings: 0 };
      map.set(key, bucket);
    }
    if (severity === "error") bucket.errors += 1;
    else bucket.warnings += 1;
  };

  for (const item of items) {
    const rel = (item.relPath ?? item.filePath).replaceAll("\\", "/").replace(/^\/+/, "");
    if (rel === "") continue;
    bump(rel, item.severity);
    let slash = rel.lastIndexOf("/");
    while (slash > 0) {
      const parent = rel.slice(0, slash);
      bump(parent, item.severity);
      slash = parent.lastIndexOf("/");
    }
  }
  return map;
}

export function createFilesStore() {
  let nextJumpNonce = 1;
  return defineStore({
    init: (): FilesViewState => ({
      expandedByProject: {},
      treeRevisionByProject: {},
      dirRevisionByProject: {},
      fileRevision: {},
      dirtyKeys: {},
      draftBuffers: {},
      pendingCloseQueue: [],
      pendingClose: null,
      searchFocusNonce: 0,
      jumpByTabKey: {},
      diagnosticsByProject: {},
    }),
    actions: {
      toggleDir: (state, scopeKey: string, relPath: string) => {
        const clean = relPath.replaceAll("\\", "/");
        const existing = state.expandedByProject[scopeKey] ?? [];
        const has = existing.includes(clean);
        const next = has ? existing.filter((item) => item !== clean) : [...existing, clean];
        return {
          ...state,
          expandedByProject: { ...state.expandedByProject, [scopeKey]: next },
        };
      },

      bumpWorkspaceChanged: (state, scopeKey: string, paths: readonly string[], dirs: readonly string[] = []) => {
        const nextTreeRev = (state.treeRevisionByProject[scopeKey] ?? 0) + 1;
        const fileRevision = { ...state.fileRevision };
        for (const rel of paths) {
          const k = fileChangeKey(scopeKey, rel);
          fileRevision[k] = (fileRevision[k] ?? 0) + 1;
        }
        const prevDirs = state.dirRevisionByProject[scopeKey] ?? {};
        const nextDirs = { ...prevDirs };
        const dirTargets = dirs.length > 0 ? dirs : [""];
        for (const rawDir of dirTargets) {
          const clean = rawDir.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
          const key = clean === "." ? "" : clean;
          nextDirs[key] = (nextDirs[key] ?? 0) + 1;
        }
        return {
          ...state,
          treeRevisionByProject: { ...state.treeRevisionByProject, [scopeKey]: nextTreeRev },
          dirRevisionByProject: { ...state.dirRevisionByProject, [scopeKey]: nextDirs },
          fileRevision,
        };
      },

      setDirty: (state, tabKey: string, dirty: boolean) => {
        const wasDirty = tabKey in state.dirtyKeys;
        if (wasDirty === dirty) return state;
        if (dirty) {
          return { ...state, dirtyKeys: { ...state.dirtyKeys, [tabKey]: true } };
        }
        const { [tabKey]: _removed, ...dirtyKeys } = state.dirtyKeys;
        return { ...state, dirtyKeys };
      },

      setDraftBuffer: (state, tabKey: string, buffer: EditorDraftBuffer) => {
        const prev = state.draftBuffers[tabKey];
        if (
          prev !== undefined &&
          prev.content === buffer.content &&
          prev.savedText === buffer.savedText &&
          prev.baseHash === buffer.baseHash
        ) {
          return state;
        }
        return { ...state, draftBuffers: { ...state.draftBuffers, [tabKey]: buffer } };
      },

      clearDraftBuffer: (state, tabKey: string) => {
        if (!(tabKey in state.draftBuffers)) return state;
        const { [tabKey]: _removed, ...draftBuffers } = state.draftBuffers;
        return { ...state, draftBuffers };
      },

      enqueuePendingClose: (state, prompt: PendingClosePrompt) => {
        const filtered = state.pendingCloseQueue.filter((item) => item.tabKey !== prompt.tabKey);
        const pendingCloseQueue = [...filtered, prompt];
        return { ...state, pendingCloseQueue, pendingClose: pendingCloseQueue[0] ?? null };
      },

      removePendingClose: (state, tabKey: string) => {
        if (!state.pendingCloseQueue.some((item) => item.tabKey === tabKey)) return state;
        const pendingCloseQueue = state.pendingCloseQueue.filter((item) => item.tabKey !== tabKey);
        return { ...state, pendingCloseQueue, pendingClose: pendingCloseQueue[0] ?? null };
      },

      requestSearchFocus: (state) => ({ ...state, searchFocusNonce: state.searchFocusNonce + 1 }),

      requestJump: (state, tabKey: string, line: number, col: number) => ({
        ...state,
        jumpByTabKey: {
          ...state.jumpByTabKey,
          [tabKey]: { nonce: nextJumpNonce++, line: Math.max(1, line), col: Math.max(1, col) },
        },
      }),

      clearJump: (state, tabKey: string) => {
        if (!(tabKey in state.jumpByTabKey)) return state;
        const { [tabKey]: _removed, ...jumpByTabKey } = state.jumpByTabKey;
        return { ...state, jumpByTabKey };
      },

      setProjectDiagnostics: (state, projectId: ProjectId, items: readonly FileDiagnosticItem[]) => ({
        ...state,
        diagnosticsByProject: { ...state.diagnosticsByProject, [projectId]: items },
      }),

      clearProjectDiagnostics: (state, projectId: ProjectId) => {
        if (!(projectId in state.diagnosticsByProject)) return state;
        const { [projectId]: _removed, ...diagnosticsByProject } = state.diagnosticsByProject;
        return { ...state, diagnosticsByProject };
      },

      dropProject: (state, projectId: ProjectId) => {
        const prefix = `${projectId}\0`;
        const { [projectId]: _e, ...expandedByProject } = state.expandedByProject;
        const { [projectId]: _r, ...treeRevisionByProject } = state.treeRevisionByProject;
        const { [projectId]: _dr, ...dirRevisionByProject } = state.dirRevisionByProject;
        const { [projectId]: _d, ...diagnosticsByProject } = state.diagnosticsByProject;
        const pendingCloseQueue = state.pendingCloseQueue.filter(
          (item) => item.projectId !== projectId && !item.tabKey.startsWith(prefix),
        );
        return {
          ...state,
          expandedByProject,
          treeRevisionByProject,
          dirRevisionByProject,
          diagnosticsByProject,
          fileRevision: omitByPrefix(state.fileRevision, prefix),
          dirtyKeys: omitByPrefix(state.dirtyKeys, prefix),
          draftBuffers: omitByPrefix(state.draftBuffers, prefix),
          jumpByTabKey: omitByPrefix(state.jumpByTabKey, prefix),
          pendingCloseQueue,
          pendingClose: pendingCloseQueue[0] ?? null,
        };
      },

      dropSession: (state, sessionId: SessionId) => {
        const scopeKey = `ses:${sessionId}`;
        const prefix = `${scopeKey}\0`;
        const { [scopeKey]: _e, ...expandedByProject } = state.expandedByProject;
        const { [scopeKey]: _r, ...treeRevisionByProject } = state.treeRevisionByProject;
        const { [scopeKey]: _dr, ...dirRevisionByProject } = state.dirRevisionByProject;
        const pendingCloseQueue = state.pendingCloseQueue.filter(
          (item) => item.sessionId !== sessionId && !item.tabKey.startsWith(prefix),
        );
        return {
          ...state,
          expandedByProject,
          treeRevisionByProject,
          dirRevisionByProject,
          fileRevision: omitByPrefix(state.fileRevision, prefix),
          dirtyKeys: omitByPrefix(state.dirtyKeys, prefix),
          draftBuffers: omitByPrefix(state.draftBuffers, prefix),
          jumpByTabKey: omitByPrefix(state.jumpByTabKey, prefix),
          pendingCloseQueue,
          pendingClose: pendingCloseQueue[0] ?? null,
        };
      },
    },
  });
}

export type FilesStore = ReturnType<typeof createFilesStore>;
