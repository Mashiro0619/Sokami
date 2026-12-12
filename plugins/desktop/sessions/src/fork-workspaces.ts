import type { SessionId } from "@sokami/contracts";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { createStore } from "@sokami/store";

export interface ForkWorkspace {
  readonly target: SessionId | "project";
  readonly path: string;
  readonly branch?: string;
  readonly sharedBy: string[];
  readonly current: boolean;
}

/** The Host resolves a chosen session's binding. No filesystem path is accepted from the dialog. */
export function forkWorkspaces(
  source: SessionSummary,
  all: readonly SessionSummary[],
  projectPath: string,
): ForkWorkspace[] {
  if (source.projectId === null) return [];
  const primary: ForkWorkspace = { target: "project", path: projectPath, sharedBy: [], current: !source.worktree };
  const trees = new Map<string, ForkWorkspace>();
  for (const session of [source, ...all]) {
    if (session.projectId !== source.projectId) continue;
    const tree = session.worktree;
    const name = session.title || session.id;
    if (!tree) {
      if (session.id !== source.id) primary.sharedBy.push(name);
      continue;
    }
    let row = trees.get(tree.id);
    if (!row) {
      row = {
        target: session.id,
        path: tree.path,
        branch: tree.branch,
        current: session.id === source.id,
        sharedBy: [],
      };
      trees.set(tree.id, row);
    }
    if (session.id !== source.id) row.sharedBy.push(name);
  }
  return [primary, ...trees.values()].sort((left, right) => Number(right.current) - Number(left.current));
}

export type ForkDecision = ForkWorkspace["target"] | null | undefined;

export function createForkPicker() {
  const choices = createStore<readonly ForkWorkspace[] | null>(null);
  let finish: ((choice: ForkDecision) => void) | undefined;
  const settle = (choice: ForkDecision) => {
    const resolve = finish;
    finish = undefined;
    choices.set(null);
    resolve?.(choice);
  };
  return {
    choices,
    settle,
    choose(rows: readonly ForkWorkspace[]): Promise<ForkDecision> {
      if (rows.length < 2) return Promise.resolve(undefined);
      if (finish) return Promise.resolve(null);
      return new Promise((resolve) => {
        finish = resolve;
        choices.set(rows);
      });
    },
  };
}
