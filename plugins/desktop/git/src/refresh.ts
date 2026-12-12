import { createStore } from "@sokami/store";

export interface GitRefresh {
  readonly revision: number;
  readonly branches: number;
  readonly worktrees: number;
  /** null means no precise path set is available. */
  readonly paths: ReadonlySet<string> | null;
}

export function workspaceKey(projectId: string, path?: string | null) {
  return path ? `${projectId}\0${path.replaceAll("\\", "/")}` : projectId;
}

export function affectsSelection(paths: ReadonlySet<string> | null, path: string) {
  if (paths === null) return true;
  const target = path.toLowerCase();
  if (paths.has(target)) return true;
  for (let i = target.indexOf("/"); i >= 0; i = target.indexOf("/", i + 1))
    if (paths.has(target.slice(0, i))) return true;
  return false;
}

/** Coalesce file events for 250 ms. Even a continuously busy repository gets an update within one second. */
export function createGitRefreshQueue() {
  const store = createStore<Readonly<Record<string, GitRefresh>>>({});
  const pending = new Map<string, { paths: Set<string> | null; branches: boolean; worktrees: boolean }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    clearTimeout(timer);
    clearTimeout(deadline);
    timer = undefined;
    deadline = undefined;
  };
  const flush = () => {
    reset();
    const next = { ...store.getSnapshot() };
    for (const [key, batch] of pending) {
      const previous = next[key];
      next[key] = {
        revision: (previous?.revision ?? 0) + 1,
        branches: (previous?.branches ?? 0) + Number(batch.branches),
        worktrees: (previous?.worktrees ?? 0) + Number(batch.worktrees),
        paths: batch.paths,
      };
    }
    pending.clear();
    store.set(next);
  };
  return {
    store,
    request(key: string, paths?: readonly string[], metadata = false) {
      const batch = pending.get(key) ?? { paths: new Set<string>(), branches: false, worktrees: false };
      batch.branches ||= metadata;
      batch.worktrees ||= metadata;
      if (!paths?.length) batch.paths = null;
      for (const path of paths ?? []) {
        const name = path.replaceAll("\\", "/").toLowerCase();
        if (name === ".git" || name.startsWith(".git/")) {
          if (name === ".git" || name === ".git/head" || name === ".git/config") {
            batch.branches = true;
            batch.worktrees = true;
          } else if (name.startsWith(".git/refs/") || name === ".git/packed-refs") batch.branches = true;
          else if (name.startsWith(".git/worktrees/")) batch.worktrees = true;
          batch.paths = null;
        } else if (batch.paths) {
          batch.paths.add(name);
          if (batch.paths.size > 2048) batch.paths = null;
        }
      }
      pending.set(key, batch);
      clearTimeout(timer);
      timer = setTimeout(flush, 250);
      deadline ??= setTimeout(flush, 1000);
    },
    dispose() {
      reset();
      pending.clear();
    },
  };
}

/** A slow Git command gets one trailing refresh instead of an ever-growing request queue. */
export function coalesceRefresh(run: () => Promise<void>) {
  let running = false;
  let trailing: PromiseWithResolvers<void> | undefined;
  const request = async (): Promise<void> => {
    if (running) {
      trailing ??= Promise.withResolvers<void>();
      return trailing.promise;
    }
    running = true;
    try {
      await run();
    } finally {
      // Resolve the current caller even when continuous filesystem events keep requesting more status reads.
      running = false;
      const queued = trailing;
      trailing = undefined;
      if (queued) void request().then(queued.resolve, queued.reject);
    }
  };
  return request;
}
