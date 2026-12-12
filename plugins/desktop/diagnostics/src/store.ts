// Reactive per-workspace diagnostics store for `@sokami/desktop-diagnostics`.

import type { ProjectId } from "@sokami/contracts";
import type { PanelScope } from "@sokami/desktop-panel";
import type {
  DiagnosticRunnerInfo,
  DiagnosticTarget,
  ProjectDiagnosticsSnapshot,
} from "@sokami/host-diagnostics/protocol";
import { defineStore } from "@sokami/store";

export function workspaceKey(projectId: ProjectId, path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/$/, "");
  return `${projectId}\0${/^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized}`;
}

export function diagnosticTarget(scope: PanelScope): DiagnosticTarget | null {
  if (!scope.projectId || !scope.workspacePath) return null;
  if (scope.scopeId === scope.projectId) return { projectId: scope.projectId };
  return scope.sessionId ? { projectId: scope.projectId, sessionId: scope.sessionId } : null;
}

export interface DiagnosticsStoreState {
  readonly byWorkspace: Readonly<Record<string, ProjectDiagnosticsSnapshot>>;
  readonly runnersByWorkspace: Readonly<Record<string, readonly DiagnosticRunnerInfo[]>>;
}

const INITIAL_STATE: DiagnosticsStoreState = { byWorkspace: {}, runnersByWorkspace: {} };

export function createDiagnosticsStore() {
  return defineStore({
    init: (): DiagnosticsStoreState => INITIAL_STATE,
    actions: {
      setSnapshot(state, snapshot: ProjectDiagnosticsSnapshot): DiagnosticsStoreState {
        const key = workspaceKey(snapshot.projectId, snapshot.workspacePath);
        if ((state.byWorkspace[key]?.revision ?? 0) >= snapshot.revision) return state;
        return { ...state, byWorkspace: { ...state.byWorkspace, [key]: snapshot } };
      },
      setRunners(state, key: string, runners: readonly DiagnosticRunnerInfo[]): DiagnosticsStoreState {
        return { ...state, runnersByWorkspace: { ...state.runnersByWorkspace, [key]: runners } };
      },
      dropProject(state, projectId: ProjectId): DiagnosticsStoreState {
        const byWorkspace = { ...state.byWorkspace };
        const runnersByWorkspace = { ...state.runnersByWorkspace };
        for (const key of Object.keys(byWorkspace)) {
          if (byWorkspace[key]?.projectId !== projectId) continue;
          delete byWorkspace[key];
          delete runnersByWorkspace[key];
        }
        return { byWorkspace, runnersByWorkspace };
      },
      clearAllSnapshots(): DiagnosticsStoreState {
        return INITIAL_STATE;
      },
    },
  });
}

export type DiagnosticsStore = ReturnType<typeof createDiagnosticsStore>;
