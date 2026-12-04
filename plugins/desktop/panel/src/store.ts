// Pure reactive model for `@sokami/desktop-panel`: per-project tab groups, close guards, kind registry, and persistence.

import type { ProjectId } from "@sokami/contracts";
import { createStore, type Source } from "@sokami/store";
import { type PersistedPanelLayout, serializePanelLayout } from "./settings.ts";
import type {
  OpenPanelTabOptions,
  PanelBeforeCloseGuard,
  PanelKindDefinition,
  PanelScope,
  PanelScopeId,
  PanelTab,
  PanelTabPatch,
  StoredPanelKindDefinition,
} from "./types.ts";

/** Built-in ephemeral tab kind for the "New Tab" launcher page (not persisted across restarts). */
export const NEW_TAB_KIND = "panel.newTab";
export const NEW_TAB_KEY = "active";

/** Collision-free internal identifier for `(kind, key)` — uses NUL so Windows paths (`D:\a.ts`) never collide. */
export function panelTabId(kind: string, key: string): string {
  return `${kind}\0${key}`;
}

export function parsePanelTabId(id: string): { readonly kind: string; readonly key: string } | null {
  const sep = id.indexOf("\0");
  if (sep <= 0 || sep === id.length - 1) return null;
  return { kind: id.slice(0, sep), key: id.slice(sep + 1) };
}

interface ScopeGroup {
  tabs: PanelTab[];
  activeId: string | null;
}

const GLOBAL_SCOPE: PanelScope = {
  scopeId: "global",
  projectId: null,
  projectPath: null,
  projectName: null,
  workspacePath: null,
  sessionId: null,
};

export interface PanelModelOptions {
  /** Called whenever `open()` wants the right workbench panel shown. */
  onReveal?(): void;
  /** Called when closing a tab leaves the active scope with no remaining tabs. */
  onDismiss?(): void;
  /** Called whenever persisted layout changes due to user/plugin mutations (not during initial hydration). */
  onLayoutChanged?(layout: PersistedPanelLayout): void;
  logWarn?(message: string, fields: Record<string, unknown>): void;
}

export interface PanelModel {
  readonly scopeSource: Source<PanelScope>;
  readonly tabsSource: Source<readonly PanelTab[]>;
  readonly activeTabSource: Source<PanelTab | null>;
  readonly kindsSource: Source<readonly StoredPanelKindDefinition[]>;
  registerKind<TDeps = undefined>(def: PanelKindDefinition<TDeps> | StoredPanelKindDefinition): () => void;
  registerBeforeClose(kind: string, guard: PanelBeforeCloseGuard): () => void;
  setScope(scope: PanelScope): void;
  open(options: OpenPanelTabOptions): void;
  activate(kind: string, key: string, scopeId?: PanelScopeId): void;
  close(kind: string, key: string, scopeId?: PanelScopeId): Promise<boolean>;
  updateTab(kind: string, key: string, patch: PanelTabPatch, scopeId?: PanelScopeId): void;
  hydrateLayout(saved: PersistedPanelLayout): void;
  pruneProjects(validProjectIds: ReadonlySet<ProjectId>): void;
  getLayoutSnapshot(): PersistedPanelLayout;
}

export function createPanelModel(options: PanelModelOptions = {}): PanelModel {
  const groups = new Map<string, ScopeGroup>();
  const kinds = new Map<string, StoredPanelKindDefinition>();
  const guards = new Map<string, Set<PanelBeforeCloseGuard>>();

  const scopeStore = createStore<PanelScope>(GLOBAL_SCOPE);
  const tabsStore = createStore<readonly PanelTab[]>([]);
  const activeTabStore = createStore<PanelTab | null>(null);
  const kindsStore = createStore<readonly StoredPanelKindDefinition[]>([]);

  let hydrated = false;
  let dirtyBeforeHydrate = false;

  const ensureGroup = (scopeId: string): ScopeGroup => {
    let group = groups.get(scopeId);
    if (group === undefined) {
      group = { tabs: [], activeId: null };
      groups.set(scopeId, group);
    }
    return group;
  };

  const syncActiveScopeSources = (): void => {
    const scopeId = scopeStore.getSnapshot().scopeId;
    const group = groups.get(scopeId);
    if (group === undefined || group.tabs.length === 0) {
      tabsStore.set([]);
      activeTabStore.set(null);
      return;
    }
    const tabsSnapshot = [...group.tabs];
    tabsStore.set(tabsSnapshot);
    const active =
      group.activeId === null
        ? (tabsSnapshot[0] ?? null)
        : (tabsSnapshot.find((tab) => panelTabId(tab.kind, tab.key) === group.activeId) ?? tabsSnapshot[0] ?? null);
    activeTabStore.set(active);
  };

  const emitLayout = (): void => {
    if (!hydrated) {
      dirtyBeforeHydrate = true;
      return;
    }
    options.onLayoutChanged?.(serializePanelLayout(groups, parsePanelTabId, NEW_TAB_KIND));
  };

  const syncKinds = (): void => {
    kindsStore.set([...kinds.values()]);
  };

  return {
    scopeSource: scopeStore,
    tabsSource: tabsStore,
    activeTabSource: activeTabStore,
    kindsSource: kindsStore,

    registerKind(def) {
      const stored = def as unknown as StoredPanelKindDefinition;
      kinds.set(stored.kind, stored);
      syncKinds();
      return () => {
        if (kinds.get(stored.kind) === stored) {
          kinds.delete(stored.kind);
          syncKinds();
        }
      };
    },

    registerBeforeClose(kind, guard) {
      let set = guards.get(kind);
      if (set === undefined) {
        set = new Set();
        guards.set(kind, set);
      }
      set.add(guard);
      return () => {
        set.delete(guard);
        if (set.size === 0) guards.delete(kind);
      };
    },

    setScope(next) {
      const prev = scopeStore.getSnapshot();
      if (
        prev.scopeId === next.scopeId &&
        prev.projectId === next.projectId &&
        prev.projectPath === next.projectPath &&
        prev.projectName === next.projectName &&
        prev.workspacePath === next.workspacePath &&
        prev.sessionId === next.sessionId
      ) {
        return;
      }
      scopeStore.set(next);
      syncActiveScopeSources();
    },

    open(openOptions) {
      const scopeId = openOptions.scopeId ?? scopeStore.getSnapshot().scopeId;
      const group = ensureGroup(scopeId);
      const id = panelTabId(openOptions.kind, openOptions.key);
      const newTabId = panelTabId(NEW_TAB_KIND, NEW_TAB_KEY);
      const existingIndex = group.tabs.findIndex((tab) => panelTabId(tab.kind, tab.key) === id);
      const shouldReplaceNewTab =
        openOptions.kind !== NEW_TAB_KIND &&
        openOptions.reveal !== false &&
        group.activeId === newTabId &&
        scopeId === scopeStore.getSnapshot().scopeId;
      const newTabIndex = shouldReplaceNewTab
        ? group.tabs.findIndex((tab) => panelTabId(tab.kind, tab.key) === newTabId)
        : -1;
      let changedLayout = false;

      if (existingIndex >= 0) {
        const existing = group.tabs[existingIndex];
        if (existing !== undefined) {
          const nextTab: PanelTab = {
            ...existing,
            ...(openOptions.params === undefined ? {} : { params: openOptions.params }),
            ...(openOptions.title === undefined ? {} : { title: openOptions.title }),
          };
          group.tabs[existingIndex] = nextTab;
        }
        if (newTabIndex >= 0) {
          group.tabs.splice(newTabIndex, 1);
        }
        if (group.activeId !== id || openOptions.params !== undefined) {
          group.activeId = id;
          changedLayout = openOptions.kind !== NEW_TAB_KIND;
        }
      } else {
        const tab: PanelTab = {
          kind: openOptions.kind,
          key: openOptions.key,
          params: openOptions.params ?? {},
          ...(openOptions.title === undefined ? {} : { title: openOptions.title }),
        };
        if (newTabIndex >= 0) {
          group.tabs[newTabIndex] = tab;
        } else {
          group.tabs.push(tab);
        }
        group.activeId = id;
        changedLayout = openOptions.kind !== NEW_TAB_KIND;
      }

      if (scopeId === scopeStore.getSnapshot().scopeId) syncActiveScopeSources();
      if (openOptions.reveal !== false) options.onReveal?.();
      if (changedLayout) emitLayout();
    },

    activate(kind, key, scopeId) {
      const targetScope = scopeId ?? scopeStore.getSnapshot().scopeId;
      const group = groups.get(targetScope);
      if (group === undefined) return;
      const id = panelTabId(kind, key);
      if (!group.tabs.some((tab) => panelTabId(tab.kind, tab.key) === id)) return;
      if (group.activeId === id) return;
      group.activeId = id;
      if (targetScope === scopeStore.getSnapshot().scopeId) syncActiveScopeSources();
      emitLayout();
    },

    async close(kind, key, scopeId) {
      const targetScope = scopeId ?? scopeStore.getSnapshot().scopeId;
      const group = groups.get(targetScope);
      if (group === undefined) return false;
      const id = panelTabId(kind, key);
      const idx = group.tabs.findIndex((tab) => panelTabId(tab.kind, tab.key) === id);
      if (idx === -1) return false;
      const tab = group.tabs[idx];
      if (tab === undefined) return false;

      const kindGuards = guards.get(kind);
      if (kindGuards !== undefined) {
        for (const guard of [...kindGuards]) {
          try {
            const allowed = await guard(tab, targetScope);
            if (!allowed) return false;
          } catch (error) {
            options.logWarn?.("panel beforeClose guard threw", { kind, key, error });
            return false;
          }
        }
      }

      // Re-find after async guards in case tabs shifted while awaiting confirmation.
      const latestIdx = group.tabs.findIndex((entry) => panelTabId(entry.kind, entry.key) === id);
      if (latestIdx === -1) return false;
      group.tabs.splice(latestIdx, 1);
      const becameEmpty = group.tabs.length === 0;
      if (becameEmpty) {
        group.activeId = null;
        groups.delete(targetScope);
      } else if (group.activeId === id) {
        const fallback = group.tabs[Math.min(latestIdx, group.tabs.length - 1)] ?? group.tabs[0];
        group.activeId = fallback === undefined ? null : panelTabId(fallback.kind, fallback.key);
      }

      const isActiveScope = targetScope === scopeStore.getSnapshot().scopeId;
      if (isActiveScope) syncActiveScopeSources();
      emitLayout();
      if (becameEmpty && isActiveScope) options.onDismiss?.();
      return true;
    },

    updateTab(kind, key, patch, scopeId) {
      const targetScope = scopeId ?? scopeStore.getSnapshot().scopeId;
      const group = groups.get(targetScope);
      if (group === undefined) return;
      const id = panelTabId(kind, key);
      const idx = group.tabs.findIndex((tab) => panelTabId(tab.kind, tab.key) === id);
      if (idx === -1) return;
      const current = group.tabs[idx];
      if (current === undefined) return;
      const next: PanelTab = {
        ...current,
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.dirty === undefined ? {} : { dirty: patch.dirty }),
        ...(patch.badge === undefined ? {} : { badge: patch.badge }),
        ...(patch.params === undefined ? {} : { params: patch.params }),
      };
      group.tabs[idx] = next;
      if (targetScope === scopeStore.getSnapshot().scopeId) syncActiveScopeSources();
      if (patch.params !== undefined) emitLayout();
    },

    hydrateLayout(saved) {
      if (hydrated) return;
      hydrated = true;
      for (const [scopeId, savedGroup] of Object.entries(saved)) {
        // Keep any tabs the user already opened before settings arrived.
        const existing = groups.get(scopeId);
        if (existing !== undefined && existing.tabs.length > 0) continue;
        const tabs: PanelTab[] = savedGroup.tabs
          .filter((item) => item.kind !== NEW_TAB_KIND)
          .map((item) => ({
            kind: item.kind,
            key: item.key,
            params: item.params,
          }));
        if (tabs.length === 0) continue;
        const activeId =
          savedGroup.active !== null && savedGroup.active.kind !== NEW_TAB_KIND
            ? panelTabId(savedGroup.active.kind, savedGroup.active.key)
            : tabs[0] !== undefined
              ? panelTabId(tabs[0].kind, tabs[0].key)
              : null;
        groups.set(scopeId, { tabs, activeId });
      }
      syncActiveScopeSources();
      if (dirtyBeforeHydrate) {
        dirtyBeforeHydrate = false;
        options.onLayoutChanged?.(serializePanelLayout(groups, parsePanelTabId, NEW_TAB_KIND));
      }
    },

    pruneProjects(validProjectIds) {
      let pruned = false;
      for (const scopeId of [...groups.keys()]) {
        if (scopeId === "global") continue;
        if (!validProjectIds.has(scopeId as ProjectId)) {
          groups.delete(scopeId);
          pruned = true;
        }
      }
      if (pruned) {
        syncActiveScopeSources();
        emitLayout();
      }
    },

    getLayoutSnapshot() {
      return serializePanelLayout(groups, parsePanelTabId, NEW_TAB_KIND);
    },
  };
}
