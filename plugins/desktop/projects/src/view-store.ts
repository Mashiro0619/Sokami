// The view store of the desktop plugin `projects`: what the project group shows beyond the projects themselves.

import type { ProjectId } from "@sokami/contracts";
import type { MessageKey } from "@sokami/desktop-i18n";
import { defineStore } from "@sokami/store";

/** The error shown below a row. */
export interface RowErrorState {
  readonly message: MessageKey;
  readonly params?: Readonly<Record<string, string>>;
  /** The raw error for "details"; `null` when the text says everything. */
  readonly details: string | null;
}

/** Where a row error stands: below a project row, or below the "add project" row. */
export type RowTarget = ProjectId | "add";

export interface ProjectsViewState {
  /** The collapsed projects. */
  readonly collapsed: readonly ProjectId[];
  /** Whether the saved collapse state has been applied. Until then the group shows as loading. */
  readonly collapsedLoaded: boolean;
  /** The project row the keyboard focus is in. */
  readonly focusedProjectId: ProjectId | null;
  readonly renamingId: ProjectId | null;
  /** The project the removal confirmation is open for. */
  readonly removingId: ProjectId | null;
  /** The project whose relocation request is under way. */
  readonly relocatingId: ProjectId | null;
  readonly rowErrors: Readonly<Partial<Record<RowTarget, RowErrorState>>>;
  /** One scroll (and focus) the interface still has to carry out. */
  readonly pendingReveal: { readonly target: RowTarget; readonly focus: boolean } | null;
}

function sameIds(a: readonly ProjectId[], b: readonly ProjectId[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function sameError(a: RowErrorState | undefined, b: RowErrorState): boolean {
  return (
    a !== undefined &&
    a.message === b.message &&
    a.details === b.details &&
    JSON.stringify(a.params ?? {}) === JSON.stringify(b.params ?? {})
  );
}

function withoutKey<T extends object>(object: T, key: keyof T): T {
  const { [key]: _dropped, ...rest } = object;
  return rest as T;
}

/** Creates the store the registration and the commands share. Every operation returns the same state when nothing changes. */
export function createProjectsViewStore() {
  return defineStore({
    init: (): ProjectsViewState => ({
      collapsed: [],
      collapsedLoaded: false,
      focusedProjectId: null,
      renamingId: null,
      removingId: null,
      relocatingId: null,
      rowErrors: {},
      pendingReveal: null,
    }),
    actions: {
      setCollapsed: (state, id: ProjectId, collapsed: boolean) => {
        if (state.collapsed.includes(id) === collapsed) return state;
        return {
          ...state,
          collapsed: collapsed ? [...state.collapsed, id] : state.collapsed.filter((item) => item !== id),
        };
      },
      replaceCollapsed: (state, ids: readonly ProjectId[]) => {
        const collapsed = [...new Set(ids)];
        if (state.collapsedLoaded && sameIds(state.collapsed, collapsed)) return state;
        return {
          ...state,
          collapsed: sameIds(state.collapsed, collapsed) ? state.collapsed : collapsed,
          collapsedLoaded: true,
        };
      },
      markCollapsedLoaded: (state) => (state.collapsedLoaded ? state : { ...state, collapsedLoaded: true }),
      setFocusedProject: (state, id: ProjectId | null) =>
        state.focusedProjectId === id ? state : { ...state, focusedProjectId: id },
      startRename: (state, id: ProjectId) => (state.renamingId === id ? state : { ...state, renamingId: id }),
      endRename: (state) => (state.renamingId === null ? state : { ...state, renamingId: null }),
      askRemove: (state, id: ProjectId) => (state.removingId === id ? state : { ...state, removingId: id }),
      closeRemove: (state) => (state.removingId === null ? state : { ...state, removingId: null }),
      setRelocating: (state, id: ProjectId | null) =>
        state.relocatingId === id ? state : { ...state, relocatingId: id },
      setRowError: (state, target: RowTarget, error: RowErrorState) =>
        sameError(state.rowErrors[target], error)
          ? state
          : { ...state, rowErrors: { ...state.rowErrors, [target]: error } },
      clearRowError: (state, target: RowTarget) =>
        target in state.rowErrors ? { ...state, rowErrors: withoutKey(state.rowErrors, target) } : state,
      requestReveal: (state, target: RowTarget, focus: boolean) =>
        state.pendingReveal?.target === target && state.pendingReveal.focus === focus
          ? state
          : { ...state, pendingReveal: { target, focus } },
      consumeReveal: (state) => (state.pendingReveal === null ? state : { ...state, pendingReveal: null }),
      /** Forgets everything about a project that is no longer registered. */
      dropProject: (state, id: ProjectId) => {
        const touched =
          state.collapsed.includes(id) ||
          id in state.rowErrors ||
          state.renamingId === id ||
          state.removingId === id ||
          state.relocatingId === id ||
          state.focusedProjectId === id ||
          state.pendingReveal?.target === id;
        if (!touched) return state;
        return {
          ...state,
          collapsed: state.collapsed.includes(id) ? state.collapsed.filter((item) => item !== id) : state.collapsed,
          rowErrors: id in state.rowErrors ? withoutKey(state.rowErrors, id) : state.rowErrors,
          renamingId: state.renamingId === id ? null : state.renamingId,
          removingId: state.removingId === id ? null : state.removingId,
          relocatingId: state.relocatingId === id ? null : state.relocatingId,
          focusedProjectId: state.focusedProjectId === id ? null : state.focusedProjectId,
          pendingReveal: state.pendingReveal?.target === id ? null : state.pendingReveal,
        };
      },
    },
  });
}

/** The store's handle. */
export type ProjectsViewStore = ReturnType<typeof createProjectsViewStore>;
