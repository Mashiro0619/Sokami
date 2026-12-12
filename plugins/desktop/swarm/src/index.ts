// Desktop plugin `swarm`: multi-agent Swarm collaboration workbench tab and Split-View-aware composer badge.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { SessionId } from "@sokami/contracts";
import type {} from "@sokami/desktop-commands";
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-models";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-slots";
import type { GitIntegrateStrategy } from "@sokami/host-git/protocol";
import type {} from "@sokami/host-swarm/protocol";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { resolveRootSessionId } from "@sokami/ui-desktop/lib/format";
import { BOARD_PAGE_SIZE, createBoardDrafts, mergeBoard } from "@sokami/ui-desktop/lib/message-board";
import { z } from "zod";
import { SwarmComposerBadge } from "./components/swarm-composer-badge.tsx";
import { SwarmPanelTab, type SwarmPanelTabDeps } from "./components/swarm-panel-tab.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createSwarmViewStore } from "./store.ts";

export const SWARM_TAB_KIND = "swarm";
export const SWARM_TAB_KEY = "main";
export const OPEN_SWARM_COMMAND = "swarm.open";

const NOTIFY_DEBOUNCE_MS = 120;

export interface SwarmDesktopServiceContract {
  open(): void;
  reload(): Promise<void>;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    swarm: SwarmDesktopServiceContract;
  }
}

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "swarm.open": undefined;
  }
}

class SwarmDesktopService extends Service implements SwarmDesktopServiceContract {
  private readonly openImpl: () => void;
  private readonly reloadImpl: () => Promise<void>;

  constructor(ctx: Context, openImpl: () => void, reloadImpl: () => Promise<void>) {
    super(ctx, "swarm");
    this.openImpl = openImpl;
    this.reloadImpl = reloadImpl;
  }

  open(): void {
    this.openImpl();
  }

  reload(): Promise<void> {
    return this.reloadImpl();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shortStrategyLabel(t: Translate, strategy: GitIntegrateStrategy): string {
  switch (strategy) {
    case "merge":
      return t("swarm.worktree.strategyShortMerge");
    case "squash":
      return t("swarm.worktree.strategyShortSquash");
    case "cherry_pick":
      return t("swarm.worktree.strategyShortCherryPick");
    case "patch":
      return t("swarm.worktree.strategyShortPatch");
  }
}

export const name = "swarm";
export const inject = ["host", "panel", "sessions", "models", "slots", "commands", "i18n"] as const;
export const Config = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const { host, panel, sessions, models, slots, commands, i18n } = ctx;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const store = createSwarmViewStore();
  let fetchSeq = 0;
  let alive = true;
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingNotifyRoots = new Set<SessionId>();
  const bgFetchSeqByRoot = new Map<SessionId, number>();

  ctx.effect(() => () => {
    alive = false;
    if (notifyTimer !== undefined) {
      clearTimeout(notifyTimer);
      notifyTimer = undefined;
    }
    pendingNotifyRoots.clear();
  });

  const currentRootSessionId = (): SessionId | null => {
    const target = sessions.currentSource.getSnapshot().current;
    if (target === null || target.kind !== "session") return null;
    return resolveRootSessionId(target.sessionId, sessions.listSource.getSnapshot());
  };

  const visiblePaneRoots = (): Set<SessionId> => {
    const list = sessions.listSource.getSnapshot();
    const panes = sessions.panesSource.getSnapshot();
    const roots = new Set<SessionId>();
    const addTarget = (t: { readonly kind: string; readonly sessionId?: SessionId } | null | undefined): void => {
      if (t !== null && t !== undefined && t.kind === "session" && t.sessionId !== undefined) {
        const root = resolveRootSessionId(t.sessionId, list);
        if (root !== null) roots.add(root);
      }
    };
    addTarget(panes.primary.target);
    addTarget(panes.secondary?.target);
    addTarget(panes.aside?.target);
    return roots;
  };

  const refreshRootInBackground = async (rootId: SessionId): Promise<void> => {
    if (host.connection.getSnapshot().state !== "connected") return;
    const seq = (bgFetchSeqByRoot.get(rootId) ?? 0) + 1;
    bgFetchSeqByRoot.set(rootId, seq);
    try {
      const res = await host.request("swarm/get", { rootSessionId: rootId, messageLimit: BOARD_PAGE_SIZE });
      if (!alive || bgFetchSeqByRoot.get(rootId) !== seq) return;
      store.cacheSnapshot(rootId, res.snapshot);
    } catch {
      // Background Split View badge prefetch ignores transient failures.
    }
  };

  const refresh = async (opts?: { readonly silent?: boolean }): Promise<void> => {
    const seq = ++fetchSeq;
    const rootId = currentRootSessionId();
    store.setRootSession(rootId);
    if (rootId === null || host.connection.getSnapshot().state !== "connected") {
      store.setLoading(false);
      return;
    }
    if (opts?.silent !== true) {
      store.setLoading(true);
    }
    try {
      const res = await host.request("swarm/get", { rootSessionId: rootId, messageLimit: BOARD_PAGE_SIZE });
      if (!alive || seq !== fetchSeq || currentRootSessionId() !== rootId) return;
      bgFetchSeqByRoot.set(rootId, (bgFetchSeqByRoot.get(rootId) ?? 0) + 1);
      store.setSnapshot(rootId, mergeBoard(store.get().snapshot, res.snapshot));
    } catch (error) {
      if (!alive || seq !== fetchSeq || currentRootSessionId() !== rootId) return;
      store.setError(errorMessage(error));
    }
  };

  const refreshVisiblePanes = (silent: boolean): void => {
    const activeRoot = currentRootSessionId();
    const roots = visiblePaneRoots();
    store.pruneCache(roots);
    void refresh({ silent });
    for (const rootId of roots) {
      if (rootId !== activeRoot) {
        void refreshRootInBackground(rootId);
      }
    }
  };

  const scheduleNotifyRefresh = (rootSessionId: SessionId): void => {
    pendingNotifyRoots.add(rootSessionId);
    if (notifyTimer !== undefined) clearTimeout(notifyTimer);
    notifyTimer = setTimeout(() => {
      notifyTimer = undefined;
      if (!alive) return;
      const dirty = Array.from(pendingNotifyRoots);
      pendingNotifyRoots.clear();
      const activeRoot = currentRootSessionId();
      const visible = visiblePaneRoots();
      for (const r of dirty) {
        if (r === activeRoot) {
          void refresh({ silent: true });
        } else if (visible.has(r)) {
          void refreshRootInBackground(r);
        }
      }
    }, NOTIFY_DEBOUNCE_MS);
  };

  const syncRootAndPanes = (): void => {
    const nextRoot = currentRootSessionId();
    if (nextRoot !== store.get().rootSessionId) {
      void refresh();
    }
    const visible = visiblePaneRoots();
    const cache = store.get().snapshotsByRoot;
    for (const rootId of visible) {
      if (rootId !== nextRoot && !Object.hasOwn(cache, rootId)) {
        void refreshRootInBackground(rootId);
      }
    }
    store.pruneCache(visible);
  };

  ctx.effect(() => sessions.currentSource.subscribe(syncRootAndPanes));
  ctx.effect(() => sessions.panesSource.subscribe(syncRootAndPanes));
  ctx.effect(() => sessions.listSource.subscribe(syncRootAndPanes));

  ctx.effect(() =>
    host.onNotification("swarm/updated", (payload) => {
      const visible = visiblePaneRoots();
      const activeRoot = currentRootSessionId();
      const currentTeamId = store.get().snapshot?.team.id;
      if (payload.rootSessionId === activeRoot || payload.swarmId === currentTeamId) {
        if (activeRoot !== null) scheduleNotifyRefresh(activeRoot);
        return;
      }
      if (visible.has(payload.rootSessionId)) {
        scheduleNotifyRefresh(payload.rootSessionId);
      } else {
        // Invalidate cached snapshot for off-screen roots so Split View badges never show stale counts.
        bgFetchSeqByRoot.set(payload.rootSessionId, (bgFetchSeqByRoot.get(payload.rootSessionId) ?? 0) + 1);
        store.invalidateCache(payload.rootSessionId);
      }
    }),
  );

  // `host.onConnected` invokes immediately when already connected — no duplicate initial `refresh()` needed.
  ctx.effect(() =>
    host.onConnected(() => {
      refreshVisiblePanes(false);
    }),
  );

  const openPanel = (targetSessionId?: SessionId): void => {
    if (targetSessionId !== undefined) {
      const panes = sessions.panesSource.getSnapshot();
      const current = sessions.currentSource.getSnapshot().current;
      const isFocused = current?.kind === "session" && current.sessionId === targetSessionId;
      if (!isFocused) {
        if (panes.primary.target?.kind === "session" && panes.primary.target.sessionId === targetSessionId) {
          sessions.focusPane("primary");
        } else if (
          panes.secondary?.target?.kind === "session" &&
          panes.secondary.target.sessionId === targetSessionId
        ) {
          sessions.focusPane("secondary");
        } else {
          sessions.open(targetSessionId);
        }
      }
    }
    panel.open({
      kind: SWARM_TAB_KIND,
      key: SWARM_TAB_KEY,
      params: {},
      reveal: true,
    });
    void refresh({ silent: store.get().snapshot !== null });
  };

  const reportError = (error: unknown): void => {
    if (!alive) return;
    toast.error(i18n.t("swarm.toast.actionFailed", { message: errorMessage(error) }));
  };

  const deps: SwarmPanelTabDeps = {
    viewSource: store.source,
    connectionSource: host.connection,
    providersSource: models.providersSource,
    t: i18n.t,
    onRefresh: () => refresh({ silent: false }),
    onCreateTeam: async (rootSessionId, title) => {
      try {
        const res = await host.request("swarm/create", {
          rootSessionId,
          ...(title !== undefined ? { title } : {}),
        });
        if (!alive) return false;
        const resolvedRoot = res.snapshot.team.rootSessionId;
        bgFetchSeqByRoot.set(resolvedRoot, (bgFetchSeqByRoot.get(resolvedRoot) ?? 0) + 1);
        if (currentRootSessionId() === resolvedRoot) {
          fetchSeq += 1;
          store.setSnapshot(resolvedRoot, res.snapshot);
        } else {
          store.cacheSnapshot(resolvedRoot, res.snapshot);
        }
        toast.success(i18n.t("swarm.toast.created"));
        return true;
      } catch (error) {
        reportError(error);
        return false;
      }
    },
    onSetTitle: async (swarmId, title) => {
      try {
        await host.request("swarm/setTitle", { swarmId, title });
        if (!alive) return false;
        await refresh({ silent: true });
        if (!alive) return false;
        toast.success(i18n.t("swarm.toast.titleUpdated"));
        return true;
      } catch (error) {
        reportError(error);
        return false;
      }
    },
    onAddMember: async (swarmId, payload) => {
      const res = await host.request("swarm/addMember", {
        swarmId,
        name: payload.name,
        brief: payload.brief,
        workspace: payload.workspace,
        ...(payload.modelId !== undefined ? { modelId: payload.modelId } : {}),
        ...(payload.fork !== undefined ? { fork: payload.fork } : {}),
        ...(payload.n !== undefined ? { n: payload.n } : {}),
        ...(payload.tasks !== undefined ? { tasks: payload.tasks } : {}),
      });
      if (!alive) return;
      const resolvedRoot = res.snapshot.team.rootSessionId;
      bgFetchSeqByRoot.set(resolvedRoot, (bgFetchSeqByRoot.get(resolvedRoot) ?? 0) + 1);
      if (currentRootSessionId() === resolvedRoot) {
        fetchSeq += 1;
        store.setSnapshot(resolvedRoot, res.snapshot);
      } else {
        store.cacheSnapshot(resolvedRoot, res.snapshot);
      }
      toast.success(
        i18n.t("swarm.addDialog.addedToast", {
          count: res.added.length,
          names: res.added.map((m) => `@${m.name}`).join(", "),
        }),
      );
    },
    onSetMemberModel: async (swarmId, memberName, modelId) => {
      try {
        const res = await host.request("swarm/setMemberModel", { swarmId, name: memberName, modelId });
        if (!alive) return;
        await refresh({ silent: true });
        if (!alive) return;
        toast.success(i18n.t("swarm.roster.modelSwitched", { name: memberName, model: res.member.modelName }));
      } catch (error) {
        reportError(error);
      }
    },
    onStopMember: async (swarmId, memberName) => {
      try {
        await host.request("swarm/stopMember", { swarmId, name: memberName });
        if (!alive) return;
        await refresh({ silent: true });
        if (!alive) return;
        toast.success(i18n.t("swarm.roster.stoppedToast", { name: memberName }));
      } catch (error) {
        reportError(error);
      }
    },
    onKillMember: async (swarmId, memberName, opts) => {
      try {
        const res = await host.request("swarm/killMember", {
          swarmId,
          name: memberName,
          cleanupWorktree: opts.cleanupWorktree,
          force: opts.force,
        });
        if (!alive) return;
        await refresh({ silent: true });
        if (!alive) return;
        toast.success(
          res.worktreeRemoved
            ? i18n.t("swarm.roster.killedWithWorktreeToast", { name: memberName })
            : i18n.t("swarm.roster.killedToast", { name: memberName }),
        );
      } catch (error) {
        reportError(error);
        throw error;
      }
    },
    sessionsSource: sessions.listSource,
    drafts: createBoardDrafts("desktop", () => window.sessionStorage, reportError),
    onEarlier: async (swarmId, beforeSeq) => {
      const root = currentRootSessionId();
      try {
        const { snapshot } = await host.request("swarm/get", { swarmId, beforeSeq, messageLimit: BOARD_PAGE_SIZE });
        if (!alive || currentRootSessionId() !== root || store.get().snapshot?.team.id !== swarmId) return;
        const current = store.get().snapshot;
        if (!snapshot) throw new Error(i18n.t("swarm.board.unavailable"));
        const merged = mergeBoard(current, snapshot, beforeSeq);
        if (merged !== current) store.setSnapshot(root, merged);
      } catch (error) {
        reportError(error);
        throw error;
      }
    },
    onPostMessage: async (swarmId, body, requestId) => {
      try {
        const res = await host.request("swarm/postMessage", { swarmId, body, requestId });
        if (!alive) return false;
        await refresh({ silent: true });
        if (!alive) return false;
        if (res.woken.length > 0) {
          toast.success(i18n.t("swarm.board.wokenToast", { members: res.woken.map((n) => `@${n}`).join(", ") }));
        } else {
          toast.success(i18n.t("swarm.board.sentToast"));
        }
        return true;
      } catch (error) {
        reportError(error);
        return false;
      }
    },
    onCreateTask: async (swarmId, input) => {
      try {
        await host.request("swarm/createTask", { swarmId, ...input });
        if (!alive) return false;
        await refresh({ silent: true });
        if (!alive) return false;
        toast.success(i18n.t("swarm.tasks.createdToast"));
        return true;
      } catch (error) {
        reportError(error);
        return false;
      }
    },
    onUpdateTask: async (swarmId, taskId, patch) => {
      try {
        await host.request("swarm/updateTask", { swarmId, taskId, ...patch });
        if (!alive) return;
        await refresh({ silent: true });
      } catch (error) {
        reportError(error);
      }
    },
    onDeleteTask: async (swarmId, taskId) => {
      try {
        const res = await host.request("swarm/deleteTask", { swarmId, taskId });
        if (!alive) return;
        await refresh({ silent: true });
        if (!alive) return;
        if (res.deleted) {
          toast.success(i18n.t("swarm.tasks.deletedToast"));
        } else {
          toast.info(i18n.t("swarm.tasks.notFoundToast"));
        }
      } catch (error) {
        reportError(error);
        throw error;
      }
    },
    onCloseTeam: async (swarmId) => {
      try {
        await host.request("swarm/close", { swarmId, stopRunning: true });
        if (!alive) return;
        await refresh({ silent: true });
        if (!alive) return;
        toast.success(i18n.t("swarm.closeDialog.closedToast"));
      } catch (error) {
        reportError(error);
        throw error;
      }
    },
    onOpenSession: (sessionId) => {
      sessions.open(sessionId);
    },
    onInspectWorktree: (projectId, path, baseBranch) =>
      host.request("git/inspectWorktree", {
        projectId,
        path,
        ...(baseBranch !== undefined ? { baseBranch } : {}),
      }),
    onIntegrateWorktree: async (projectId, path, targetBranch, strategy) => {
      const res = await host.request("git/integrateWorktree", {
        projectId,
        path,
        ...(targetBranch !== undefined ? { targetBranch } : {}),
        strategy,
      });
      if (alive && res.ok) {
        toast.success(
          i18n.t("swarm.worktree.mergedToast", {
            strategy: shortStrategyLabel(i18n.t, strategy),
            branch: res.targetBranch,
          }),
        );
      }
      return res;
    },
    onSetActiveTab: (tab) => store.setActiveTab(tab),
    onSetMemberFilter: (filter) => store.setMemberFilter(filter),
    onSetTaskStatusFilter: (filter) => store.setTaskStatusFilter(filter),
  };

  panel.registerKind<SwarmPanelTabDeps>({
    kind: SWARM_TAB_KIND,
    icon: "Users",
    title: () => i18n.t("swarm.tabTitle"),
    component: SwarmPanelTab,
    deps,
    launcher: {
      id: "swarm",
      order: 58,
      label: () => i18n.t("swarm.launcher"),
      defaultKey: SWARM_TAB_KEY,
      defaultParams: () => ({}),
    },
  });

  commands.register({
    id: OPEN_SWARM_COMMAND,
    title: "swarm.command.open",
    run: () => openPanel(),
  });

  slots.register(
    {
      name: "composer.header",
      id: "swarm-badge",
      order: 18,
      inject: () => ({
        sources: {
          view: store.source,
          sessions: sessions.listSource,
        },
        onOpen: (sessionId: SessionId) => openPanel(sessionId),
      }),
    },
    SwarmComposerBadge,
  );

  new SwarmDesktopService(
    ctx,
    () => openPanel(),
    () => refresh({ silent: false }),
  );
}
