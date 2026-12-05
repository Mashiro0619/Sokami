// Terminal view store (interactive PTYs + background shell jobs) and zero-re-render PTY output stream bus.

import type { BackgroundJobId, ProjectId, SessionId, TerminalId } from "@sokami/contracts";
import type { Target } from "@sokami/desktop-sessions";
import type { AvailableTerminalShell, TerminalInfo } from "@sokami/host-terminals/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
import { defineStore } from "@sokami/store";

export type ActiveTerminalEntry =
  | { readonly kind: "pty"; readonly id: TerminalId }
  | { readonly kind: "job"; readonly id: BackgroundJobId };

export interface TerminalViewState {
  readonly terminals: readonly TerminalInfo[];
  readonly shells: readonly AvailableTerminalShell[];
  readonly jobs: readonly BackgroundJobInfo[];
  /** Active selected tab per scope key (`projectId` or `"global"`). */
  readonly activeByScope: Readonly<Record<string, ActiveTerminalEntry | null>>;
}

export function terminalScopeKey(projectId: ProjectId | null, sessionId?: SessionId | null): string {
  if (sessionId !== undefined && sessionId !== null) return `ses:${sessionId}`;
  return projectId ?? "global";
}

/** True when `jobCwd` is inside `projectPath` (normalizing Windows separators, drive roots like `D:\`, and casing). */
export function isJobInProject(jobCwd: string, projectPath: string): boolean {
  const normProj = projectPath.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const normCwd = jobCwd.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  if (normProj === "") return false;
  return normCwd === normProj || normCwd.startsWith(`${normProj}/`);
}

/**
 * Selects running background shell jobs relevant to the active composer target:
 * - On an open session: only jobs spawned by that session (prevents cross-session / no-project leakage).
 * - On a "new session" view with a project: running jobs within that project; without a project: none.
 */
export function filterBarBackgroundJobs(
  jobs: readonly BackgroundJobInfo[],
  target: Target,
  projectPath: string | null,
): BackgroundJobInfo[] {
  const running = jobs.filter((job) => job.status === "running");
  if (running.length === 0) return running;
  if (target.kind === "session") {
    return running.filter((job) => job.sessionId === target.sessionId);
  }
  if (projectPath === null) return [];
  return running.filter((job) => isJobInProject(job.cwd, projectPath));
}

export function createTerminalStore() {
  return defineStore({
    init: (): TerminalViewState => ({
      terminals: [],
      shells: [],
      jobs: [],
      activeByScope: {},
    }),
    actions: {
      setTerminals: (state, terminals: readonly TerminalInfo[]) => ({ ...state, terminals }),
      upsertTerminal: (state, terminal: TerminalInfo) => {
        const idx = state.terminals.findIndex((item) => item.id === terminal.id);
        const terminals =
          idx === -1 ? [...state.terminals, terminal] : state.terminals.map((item, i) => (i === idx ? terminal : item));
        return { ...state, terminals };
      },
      removeTerminal: (state, terminalId: TerminalId) => {
        const terminals = state.terminals.filter((item) => item.id !== terminalId);
        if (terminals.length === state.terminals.length) return state;
        const activeByScope: Record<string, ActiveTerminalEntry | null> = { ...state.activeByScope };
        for (const [scopeKey, entry] of Object.entries(activeByScope)) {
          if (entry?.kind === "pty" && entry.id === terminalId) {
            const replacement = terminals.find((t) => terminalScopeKey(t.projectId, t.sessionId) === scopeKey);
            activeByScope[scopeKey] = replacement === undefined ? null : { kind: "pty", id: replacement.id };
          }
        }
        return { ...state, terminals, activeByScope };
      },
      removeSessionTerminals: (state, sessionId: SessionId) => {
        const scopeKey = terminalScopeKey(null, sessionId);
        const terminals = state.terminals.filter((item) => item.sessionId !== sessionId);
        if (terminals.length === state.terminals.length && !(scopeKey in state.activeByScope)) return state;
        const { [scopeKey]: _removed, ...activeByScope } = state.activeByScope;
        return { ...state, terminals, activeByScope };
      },
      setShells: (state, shells: readonly AvailableTerminalShell[]) => ({ ...state, shells }),
      setJobs: (state, jobs: readonly BackgroundJobInfo[]) => ({ ...state, jobs }),
      upsertJob: (state, job: BackgroundJobInfo) => {
        const idx = state.jobs.findIndex((item) => item.id === job.id);
        const jobs = idx === -1 ? [job, ...state.jobs] : state.jobs.map((item, i) => (i === idx ? job : item));
        return { ...state, jobs };
      },
      removeJob: (state, jobId: BackgroundJobId) => {
        const jobs = state.jobs.filter((item) => item.id !== jobId);
        if (jobs.length === state.jobs.length) return state;
        const activeByScope: Record<string, ActiveTerminalEntry | null> = { ...state.activeByScope };
        for (const [scopeKey, entry] of Object.entries(activeByScope)) {
          if (entry?.kind === "job" && entry.id === jobId) {
            const replacement = state.terminals.find((t) => terminalScopeKey(t.projectId, t.sessionId) === scopeKey);
            activeByScope[scopeKey] = replacement === undefined ? null : { kind: "pty", id: replacement.id };
          }
        }
        return { ...state, jobs, activeByScope };
      },
      setActive: (state, scopeKey: string, entry: ActiveTerminalEntry | null) => ({
        ...state,
        activeByScope: { ...state.activeByScope, [scopeKey]: entry },
      }),
    },
  });
}

export type TerminalStore = ReturnType<typeof createTerminalStore>;

/** Direct per-terminal pub/sub bus so high-throughput PTY output writes straight into xterm.js without React renders. */
export function createTerminalDataBus() {
  const listeners = new Map<TerminalId, Set<(data: string) => void>>();

  return {
    emit(terminalId: TerminalId, data: string): void {
      const set = listeners.get(terminalId);
      if (set === undefined) return;
      for (const listener of set) listener(data);
    },
    subscribe(terminalId: TerminalId, listener: (data: string) => void): () => void {
      let set = listeners.get(terminalId);
      if (set === undefined) {
        set = new Set();
        listeners.set(terminalId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(terminalId);
      };
    },
  };
}

export type TerminalDataBus = ReturnType<typeof createTerminalDataBus>;
