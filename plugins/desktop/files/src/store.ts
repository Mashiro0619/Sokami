// View store of `@sokami/desktop-files`: expanded directories, external change counters, dirty guards, and diagnostics.

import type { ProjectId } from "@sokami/contracts";
import { defineStore } from "@sokami/store";
import type { FileDiagnosticItem } from "./types.ts";

export interface PendingClosePrompt {
  readonly tabKey: string;
  readonly projectId: ProjectId;
  readonly relPath: string;
}

export interface JumpRequest {
  readonly nonce: number;
  readonly line: number;
  readonly col: number;
}

export interface FilesViewState {
  /** Expanded relative directory paths per project (root `""` is always loaded). */
  readonly expandedByProject: Readonly<Partial<Record<ProjectId, readonly string[]>>>;
  /** Incremented whenever `workspace/changed` touches a project or directory. */
  readonly treeRevisionByProject: Readonly<Partial<Record<ProjectId, number>>>;
  /** Per-directory revision counter per project so `FileTreeTab` reloads only modified directories. */
  readonly dirRevisionByProject: Readonly<Partial<Record<ProjectId, Readonly<Record<string, number>>>>>;
  /** Monotonic revision per `${projectId}\0${relPath}` triggered on `workspace/changed` for live editor reload. */
  readonly fileRevision: Readonly<Record<string, number>>;
  /** Set of currently dirty editor tab keys (`${projectId}\0${relPath}`). */
  readonly dirtyKeys: Readonly<Record<string, true>>;
  /** Active dirty-close confirmation request (resolved via Save / Discard / Cancel). */
  readonly pendingClose: PendingClosePrompt | null;
  /** Incremented when `files.quickOpen` (`Ctrl+P`) requests focus on the search input. */
  readonly searchFocusNonce: number;
  /** Pending cursor jump target per editor tab key. */
  readonly jumpByTabKey: Readonly<Record<string, JumpRequest>>;
  /** Project diagnostics grouped by normalized relative path (populated by `desktop-diagnostics`). */
  readonly diagnosticsByProject: Readonly<Partial<Record<ProjectId, readonly FileDiagnosticItem[]>>>;
}

export function fileChangeKey(projectId: ProjectId, relPath: string): string {
  return `${projectId}\0${relPath.replaceAll("\\", "/")}`;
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
      pendingClose: null,
      searchFocusNonce: 0,
      jumpByTabKey: {},
      diagnosticsByProject: {},
    }),
    actions: {
      toggleDir: (state, projectId: ProjectId, relPath: string) => {
        const clean = relPath.replaceAll("\\", "/");
        const existing = state.expandedByProject[projectId] ?? [];
        const has = existing.includes(clean);
        const next = has ? existing.filter((item) => item !== clean) : [...existing, clean];
        return {
          ...state,
          expandedByProject: { ...state.expandedByProject, [projectId]: next },
        };
      },

      setExpandedDirs: (state, projectId: ProjectId, dirs: readonly string[]) => ({
        ...state,
        expandedByProject: { ...state.expandedByProject, [projectId]: [...dirs] },
      }),

      bumpWorkspaceChanged: (state, projectId: ProjectId, paths: readonly string[], dirs: readonly string[] = []) => {
        const nextTreeRev = (state.treeRevisionByProject[projectId] ?? 0) + 1;
        const fileRevision = { ...state.fileRevision };
        for (const rel of paths) {
          const k = fileChangeKey(projectId, rel);
          fileRevision[k] = (fileRevision[k] ?? 0) + 1;
        }
        const prevDirs = state.dirRevisionByProject[projectId] ?? {};
        const nextDirs = { ...prevDirs };
        const dirTargets = dirs.length > 0 ? dirs : [""];
        for (const rawDir of dirTargets) {
          const clean = rawDir.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
          const key = clean === "." ? "" : clean;
          nextDirs[key] = (nextDirs[key] ?? 0) + 1;
        }
        return {
          ...state,
          treeRevisionByProject: { ...state.treeRevisionByProject, [projectId]: nextTreeRev },
          dirRevisionByProject: { ...state.dirRevisionByProject, [projectId]: nextDirs },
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

      setPendingClose: (state, prompt: PendingClosePrompt | null) =>
        state.pendingClose === prompt ? state : { ...state, pendingClose: prompt },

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
        const { [projectId]: _e, ...expandedByProject } = state.expandedByProject;
        const { [projectId]: _r, ...treeRevisionByProject } = state.treeRevisionByProject;
        const { [projectId]: _dr, ...dirRevisionByProject } = state.dirRevisionByProject;
        const { [projectId]: _d, ...diagnosticsByProject } = state.diagnosticsByProject;
        return { ...state, expandedByProject, treeRevisionByProject, dirRevisionByProject, diagnosticsByProject };
      },
    },
  });
}

export type FilesStore = ReturnType<typeof createFilesStore>;
