// Reactive per-project diagnostics store for `@sokami/desktop-diagnostics`.

import type { ProjectId } from "@sokami/contracts";
import type { DiagnosticRunnerInfo, ProjectDiagnosticsSnapshot } from "@sokami/host-diagnostics/protocol";
import { defineStore } from "@sokami/store";

export interface DiagnosticsStoreState {
  readonly byProject: Readonly<Record<string, ProjectDiagnosticsSnapshot>>;
  readonly runnersByProject: Readonly<Record<string, readonly DiagnosticRunnerInfo[]>>;
}

const INITIAL_STATE: DiagnosticsStoreState = {
  byProject: {},
  runnersByProject: {},
};

export function createDiagnosticsStore() {
  return defineStore({
    init: (): DiagnosticsStoreState => INITIAL_STATE,
    actions: {
      setSnapshot(state, snapshot: ProjectDiagnosticsSnapshot): DiagnosticsStoreState {
        return {
          ...state,
          byProject: { ...state.byProject, [snapshot.projectId]: snapshot },
        };
      },
      setRunners(state, projectId: ProjectId, runners: readonly DiagnosticRunnerInfo[]): DiagnosticsStoreState {
        return {
          ...state,
          runnersByProject: { ...state.runnersByProject, [projectId]: runners },
        };
      },
      dropProject(state, projectId: ProjectId): DiagnosticsStoreState {
        if (!(projectId in state.byProject) && !(projectId in state.runnersByProject)) return state;
        const { [projectId]: _s, ...nextByProject } = state.byProject;
        const { [projectId]: _r, ...nextRunners } = state.runnersByProject;
        return { byProject: nextByProject, runnersByProject: nextRunners };
      },
      clearAllSnapshots(state): DiagnosticsStoreState {
        if (Object.keys(state.byProject).length === 0) return state;
        return { ...state, byProject: {} };
      },
    },
  });
}

export type DiagnosticsStore = ReturnType<typeof createDiagnosticsStore>;
