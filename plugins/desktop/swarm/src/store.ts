// View store for `@sokami/desktop-swarm` with per-root snapshot caching for Split View badges.

import type { SessionId } from "@sokami/contracts";
import type { SwarmSnapshot, SwarmTaskStatus } from "@sokami/host-swarm/protocol";
import { createStore, type Source } from "@sokami/store";

export type SwarmPanelSubTab = "board" | "roster" | "tasks";

export interface SwarmViewState {
  readonly rootSessionId: SessionId | null;
  readonly snapshot: SwarmSnapshot | null;
  /** True once at least one response arrived for the current `rootSessionId` (prevents empty-state flash on switch). */
  readonly loaded: boolean;
  readonly snapshotsByRoot: Readonly<Record<string, SwarmSnapshot | null>>;
  readonly loading: boolean;
  readonly error: string | null;
  readonly activeTab: SwarmPanelSubTab;
  readonly memberFilter: string;
  readonly taskStatusFilter: SwarmTaskStatus | "all";
}

export interface SwarmViewStore {
  readonly source: Source<SwarmViewState>;
  get(): SwarmViewState;
  setRootSession(rootSessionId: SessionId | null): void;
  setLoading(loading: boolean): void;
  setSnapshot(rootSessionId: SessionId | null, snapshot: SwarmSnapshot | null): void;
  cacheSnapshot(rootSessionId: SessionId, snapshot: SwarmSnapshot | null): void;
  invalidateCache(rootSessionId: SessionId): void;
  pruneCache(keepRoots: ReadonlySet<SessionId>): void;
  setError(error: string | null): void;
  setActiveTab(tab: SwarmPanelSubTab): void;
  setMemberFilter(memberFilter: string): void;
  setTaskStatusFilter(filter: SwarmTaskStatus | "all"): void;
}

const INITIAL_STATE: SwarmViewState = {
  rootSessionId: null,
  snapshot: null,
  loaded: false,
  snapshotsByRoot: {},
  loading: false,
  error: null,
  activeTab: "board",
  memberFilter: "all",
  taskStatusFilter: "all",
};

export function createSwarmViewStore(): SwarmViewStore {
  const store = createStore<SwarmViewState>(INITIAL_STATE);

  return {
    source: store,
    get: () => store.getSnapshot(),
    setRootSession(rootSessionId) {
      store.update((prev) => {
        if (prev.rootSessionId === rootSessionId) return prev;
        if (rootSessionId === null) {
          return {
            ...prev,
            rootSessionId: null,
            snapshot: null,
            loaded: true,
            loading: false,
            error: null,
            memberFilter: "all",
          };
        }
        const hasCached = Object.hasOwn(prev.snapshotsByRoot, rootSessionId);
        return {
          ...prev,
          rootSessionId,
          snapshot: hasCached ? (prev.snapshotsByRoot[rootSessionId] ?? null) : null,
          loaded: hasCached,
          error: null,
          memberFilter: "all",
        };
      });
    },
    setLoading(loading) {
      store.update((prev) => (prev.loading === loading ? prev : { ...prev, loading }));
    },
    setSnapshot(rootSessionId, snapshot) {
      store.update((prev) => {
        const nextCache: Record<string, SwarmSnapshot | null> = { ...prev.snapshotsByRoot };
        if (rootSessionId !== null) {
          nextCache[rootSessionId] = snapshot;
        }
        if (snapshot !== null) {
          nextCache[snapshot.team.rootSessionId] = snapshot;
        }
        return {
          ...prev,
          rootSessionId,
          snapshot,
          loaded: true,
          snapshotsByRoot: nextCache,
          loading: false,
          error: null,
        };
      });
    },
    cacheSnapshot(rootSessionId, snapshot) {
      store.update((prev) => {
        const isActive =
          prev.rootSessionId === rootSessionId ||
          (snapshot !== null && prev.rootSessionId === snapshot.team.rootSessionId);
        // Never allow a background Split View prefetch to clobber the active root session's fresher snapshot.
        if (isActive && prev.loaded) {
          return prev;
        }
        const nextCache: Record<string, SwarmSnapshot | null> = {
          ...prev.snapshotsByRoot,
          [rootSessionId]: snapshot,
        };
        if (snapshot !== null) {
          nextCache[snapshot.team.rootSessionId] = snapshot;
        }
        return {
          ...prev,
          snapshotsByRoot: nextCache,
          ...(isActive ? { snapshot, loaded: true } : {}),
        };
      });
    },
    invalidateCache(rootSessionId) {
      store.update((prev) => {
        if (!Object.hasOwn(prev.snapshotsByRoot, rootSessionId)) return prev;
        const nextCache = { ...prev.snapshotsByRoot };
        delete nextCache[rootSessionId];
        return { ...prev, snapshotsByRoot: nextCache };
      });
    },
    pruneCache(keepRoots) {
      store.update((prev) => {
        const keys = Object.keys(prev.snapshotsByRoot);
        if (keys.length <= 8) return prev;
        let changed = false;
        const next: Record<string, SwarmSnapshot | null> = {};
        for (const k of keys) {
          if (keepRoots.has(k as SessionId) || k === prev.rootSessionId) {
            next[k] = prev.snapshotsByRoot[k] ?? null;
          } else {
            changed = true;
          }
        }
        return changed ? { ...prev, snapshotsByRoot: next } : prev;
      });
    },
    setError(error) {
      store.update((prev) => ({ ...prev, loading: false, loaded: true, error }));
    },
    setActiveTab(activeTab) {
      store.update((prev) => (prev.activeTab === activeTab ? prev : { ...prev, activeTab }));
    },
    setMemberFilter(memberFilter) {
      store.update((prev) => (prev.memberFilter === memberFilter ? prev : { ...prev, memberFilter }));
    },
    setTaskStatusFilter(taskStatusFilter) {
      store.update((prev) => (prev.taskStatusFilter === taskStatusFilter ? prev : { ...prev, taskStatusFilter }));
    },
  };
}
