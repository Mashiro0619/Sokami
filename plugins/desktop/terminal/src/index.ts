// Desktop plugin `terminal`: lazy xterm.js multi-tab PTY terminal (bottom drawer + aside panel) and background jobs view.

import type { Context } from "@deepseek-ai/cordis";
import type { BackgroundJobId, TerminalId } from "@sokami/contracts";
// Type only: brings in `ctx.native`, `ctx.panel`, `ctx.shell`, `composer.notice`, `terminal/*`, and `shell/*` contracts.
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-native";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type { TerminalDock } from "@sokami/desktop-shell";
import type {} from "@sokami/host-terminals/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
import { watchRemoved } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { createElement } from "react";
import { z } from "zod";
import { BackgroundJobsBar } from "./components/background-jobs-bar.tsx";
import { TerminalSettingsSection } from "./components/terminal-settings-section.tsx";
import { TerminalWorkspace, type TerminalWorkspaceDeps } from "./components/terminal-workspace.tsx";
import type {
  BackgroundJobsBarInjected,
  BottomTerminalInjected,
  BottomTerminalProps,
  TerminalSettingsInjected,
} from "./entries.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createTerminalDataBus, createTerminalStore, terminalScopeKey } from "./store.ts";
import { createTerminalWriter } from "./stream.ts";

export const name = "terminal";
export const inject = ["host", "shell", "panel", "native", "settings", "slots", "i18n"];

export const Config = z.strictObject({});

const PANEL_TERMINAL_KIND = "terminal.dock";
const PANEL_TERMINAL_KEY = "dock";

function RegisteredBottomTerminal({
  closeBottom,
  useBottomOpen,
  useState: useTerminalState,
  useScope,
  useConnection,
  useTerminalDock,
  deps,
}: BottomTerminalProps) {
  const bottomOpen = useBottomOpen();
  const state = useTerminalState();
  const scope = useScope();
  const connection = useConnection();
  const dock = useTerminalDock();
  return createElement(TerminalWorkspace, {
    hostLocation: "bottom",
    visible: bottomOpen,
    state,
    scope,
    connection,
    dock,
    onCloseDrawer: closeBottom,
    deps,
  });
}

function RegisteredAsideTerminal({
  active,
  useSource,
  deps,
}: PanelTabComponentProps & { readonly deps: TerminalWorkspaceDeps }) {
  const state = useSource(deps.store);
  const scope = useSource(deps.scopeSource);
  const connection = useSource(deps.connectionSource);
  const dock = useSource(deps.terminalDockSource);
  const asideOpen = useSource(deps.asideOpenSource);
  return createElement(TerminalWorkspace, {
    hostLocation: "aside",
    visible: active && asideOpen,
    state,
    scope,
    connection,
    dock,
    deps,
  });
}

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const shell = ctx.shell;
  const panel = ctx.panel;
  const native = ctx.native;
  const settings = ctx.settings;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const store = createTerminalStore();
  const dataBus = createTerminalDataBus();
  const autoSpawnedScopes = new Set<string>();
  let terminalRevision = 0;
  let latestTerminalSync = 0;
  let jobEventSeq = 0;
  let latestJobsSyncId = 0;
  const liveJobOverrides = new Map<BackgroundJobId, { seq: number; job: BackgroundJobInfo }>();
  const removedJobTombstones = new Map<BackgroundJobId, number>();
  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
  });

  const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const refreshTerminals = async (): Promise<void> => {
    const sync = ++latestTerminalSync;
    store.actions.loadingTerminals();
    try {
      while (!disposed && sync === latestTerminalSync) {
        const revision = terminalRevision;
        const { terminals } = await host.request("terminal/list", {});
        if (disposed || sync !== latestTerminalSync) return;
        if (revision !== terminalRevision) continue;
        store.actions.setTerminals(terminals);
        return;
      }
    } catch (error) {
      if (disposed || sync !== latestTerminalSync) return;
      logger.warn("terminal/list failed", { error });
      toast.error(i18n.t("terminal.failed", { reason: describe(error) }), {
        action: { label: i18n.t("terminal.retry"), onClick: () => void refreshTerminals() },
      });
    }
  };

  const refreshAll = (): void => {
    if (host.connection.getSnapshot().state !== "connected") return;
    void refreshTerminals();
    void host
      .request("terminal/shells", {})
      .then(({ shells }) => {
        if (!disposed) store.actions.setShells(shells);
      })
      .catch(() => {});
    const syncId = ++latestJobsSyncId;
    const startedAtSeq = jobEventSeq;
    void host
      .request("shell/listJobs", {})
      .then(({ jobs }) => {
        if (disposed || syncId !== latestJobsSyncId) return;
        const merged = new Map<BackgroundJobId, BackgroundJobInfo>();
        for (const job of jobs) merged.set(job.id, job);
        for (const [id, seq] of removedJobTombstones) {
          if (seq > startedAtSeq) merged.delete(id);
          else removedJobTombstones.delete(id);
        }
        // Preserve any live `shell/jobUpdated` push that arrived while `shell/listJobs` was in-flight.
        for (const [id, entry] of liveJobOverrides) {
          if (entry.seq > startedAtSeq) merged.set(id, entry.job);
          else liveJobOverrides.delete(id);
        }
        store.actions.setJobs([...merged.values()]);
      })
      .catch(() => {});
  };

  host.onConnected(() => refreshAll());

  host.onNotification("terminal/data", ({ terminalId, data, seq }) => {
    dataBus.emit(terminalId, data, seq);
  });
  host.onNotification("terminal/updated", ({ terminal }) => {
    terminalRevision++;
    store.actions.upsertTerminal(terminal);
  });
  host.onNotification("terminal/removed", ({ terminalId }) => {
    terminalRevision++;
    store.actions.removeTerminal(terminalId);
  });
  host.onNotification("shell/jobUpdated", ({ job }) => {
    jobEventSeq += 1;
    removedJobTombstones.delete(job.id);
    liveJobOverrides.set(job.id, { seq: jobEventSeq, job });
    store.actions.upsertJob(job);
  });
  host.onNotification("shell/jobRemoved", ({ jobId }) => {
    jobEventSeq += 1;
    liveJobOverrides.delete(jobId);
    removedJobTombstones.set(jobId, jobEventSeq);
    store.actions.removeJob(jobId);
  });

  const prevAsideTabByScope = new Map<string, { kind: string; key: string }>();

  const toggleDock = (target: TerminalDock): void => {
    shell.setTerminalDock(target);
    if (target === "aside") {
      shell.setBottomOpen(false);
      panel.open({
        kind: PANEL_TERMINAL_KIND,
        key: PANEL_TERMINAL_KEY,
        params: {},
        reveal: true,
      });
    } else {
      prevAsideTabByScope.delete(panel.scopeSource.getSnapshot().scopeId);
      void panel.close(PANEL_TERMINAL_KIND, PANEL_TERMINAL_KEY);
      shell.setBottomOpen(true);
    }
  };

  const resolveActiveScopeKey = (): string => {
    const scope = panel.scopeSource.getSnapshot();
    const isolatedSessionId =
      scope.sessionId !== null &&
      (scope.projectId === null || (scope.workspacePath !== null && scope.workspacePath !== scope.projectPath))
        ? scope.sessionId
        : null;
    return terminalScopeKey(scope.projectId, isolatedSessionId);
  };

  ctx.plugin({
    name: "terminal-sessions",
    inject: ["sessions"],
    apply(inner: Context) {
      inner.effect(() =>
        watchRemoved(
          inner.sessions.listSource,
          () => inner.sessions.list().map((s) => s.id),
          (id) => {
            autoSpawnedScopes.delete(terminalScopeKey(null, id));
          },
        ),
      );
    },
  });

  ctx.effect(() => {
    const syncAsideActive = (): void => {
      const isTerminal = panel.activeTabSource.getSnapshot()?.kind === PANEL_TERMINAL_KIND;
      shell.setAsideTerminalActive(isTerminal);
      if (!isTerminal) {
        prevAsideTabByScope.delete(panel.scopeSource.getSnapshot().scopeId);
      }
    };
    const syncAsideOpen = (): void => {
      if (!shell.asideOpen.getSnapshot()) {
        prevAsideTabByScope.delete(panel.scopeSource.getSnapshot().scopeId);
      }
    };
    syncAsideActive();
    const unsubTab = panel.activeTabSource.subscribe(syncAsideActive);
    const unsubOpen = shell.asideOpen.subscribe(syncAsideOpen);
    return () => {
      unsubTab();
      unsubOpen();
      prevAsideTabByScope.clear();
      shell.setAsideTerminalActive(false);
    };
  });

  ctx.effect(() =>
    shell.registerAsideTerminalToggle(() => {
      const scopeId = panel.scopeSource.getSnapshot().scopeId;
      const asideIsOpen = shell.asideOpen.getSnapshot();
      const activeTab = panel.activeTabSource.getSnapshot();
      if (asideIsOpen && activeTab?.kind === PANEL_TERMINAL_KIND) {
        const prev = prevAsideTabByScope.get(scopeId);
        prevAsideTabByScope.delete(scopeId);
        if (prev !== undefined) {
          panel.activate(prev.kind, prev.key);
          if (panel.activeTabSource.getSnapshot()?.kind !== PANEL_TERMINAL_KIND) {
            return;
          }
        }
        shell.setAsideOpen(false);
        return;
      }
      if (asideIsOpen && activeTab !== null && activeTab.kind !== PANEL_TERMINAL_KIND) {
        prevAsideTabByScope.set(scopeId, { kind: activeTab.kind, key: activeTab.key });
      } else {
        prevAsideTabByScope.delete(scopeId);
      }
      panel.open({
        kind: PANEL_TERMINAL_KIND,
        key: PANEL_TERMINAL_KEY,
        params: {},
        reveal: true,
      });
    }),
  );

  const stop = async (terminalId: TerminalId, close: boolean) => {
    try {
      if (close) {
        await host.request("terminal/close", { terminalId });
        // Also reconcile a tab whose terminal had already been removed while disconnected.
        store.actions.removeTerminal(terminalId);
      } else {
        await host.request("terminal/kill", { terminalId });
      }
    } catch (error) {
      toast.error(i18n.t("terminal.stopFailed", { reason: describe(error) }));
    }
  };
  const deps: TerminalWorkspaceDeps = {
    store,
    dataBus,
    autoSpawnedScopes,
    scopeSource: panel.scopeSource,
    connectionSource: host.connection,
    terminalDockSource: shell.terminalDock,
    bottomOpenSource: shell.bottomOpen,
    asideOpenSource: shell.asideOpen,
    t: i18n.t,
    createTerminal: async (projectId, preferredShell, sessionId) => {
      try {
        const { terminal } = await host.request("terminal/create", {
          projectId,
          ...(sessionId !== undefined && sessionId !== null ? { sessionId } : {}),
          ...(preferredShell !== undefined ? { shell: preferredShell } : {}),
        });
        if (!store.getSnapshot().terminals.some((entry) => entry.id === terminal.id)) return;
        store.actions.setActive(terminalScopeKey(terminal.projectId, terminal.sessionId), {
          kind: "pty",
          id: terminal.id,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        toast.error(i18n.t("terminal.createFailed", { reason }));
      }
    },
    attachTerminal: async (terminalId, cols, rows) => {
      const res = await host.request("terminal/attach", {
        terminalId,
        ...(cols !== undefined && rows !== undefined ? { cols, rows } : {}),
      });
      return res;
    },
    detachTerminal: (terminalId) => {
      if (host.connection.getSnapshot().state !== "connected") return;
      void host.request("terminal/detach", { terminalId }).catch((error) => {
        logger.warn("terminal/detach failed", { terminalId, error });
      });
    },
    writeTerminal: createTerminalWriter(async (terminalId, data) => {
      await host.request("terminal/write", { terminalId, data });
    }),
    resizeTerminal: async (terminalId, cols, rows) => {
      await host.request("terminal/resize", { terminalId, cols, rows });
    },
    killTerminal: (id) => stop(id, false),
    closeTerminal: (id) => stop(id, true),
    killJob: async (jobId) => {
      try {
        const res = await host.request("shell/killJob", { jobId });
        if (res.killed) toast(i18n.t("terminal.jobs.stopped"));
      } catch (error: unknown) {
        logger.warn("shell/killJob failed", { jobId, error });
        toast.error(i18n.t("terminal.jobs.stopFailed"));
      }
    },
    dismissJob: async (jobId) => {
      try {
        const res = await host.request("shell/dismissJob", { jobId });
        if (res.dismissed) {
          jobEventSeq += 1;
          liveJobOverrides.delete(jobId);
          removedJobTombstones.set(jobId, jobEventSeq);
          store.actions.removeJob(jobId);
        }
      } catch (error: unknown) {
        logger.warn("shell/dismissJob failed", { jobId, error });
        toast.error(i18n.t("terminal.jobs.stopFailed"));
      }
    },
    readJobOutput: async (jobId) => {
      const res = await host.request("shell/readJobOutput", { jobId });
      return res.output;
    },
    openExternal: (url) => {
      native.shell.openExternal(url).catch((error: unknown) => {
        logger.warn("failed to open terminal url", { url, error });
      });
    },
    toggleDock,
  };

  const inspectJob = (jobId: BackgroundJobId): void => {
    const scopeKey = resolveActiveScopeKey();
    store.actions.setActive(scopeKey, { kind: "job", id: jobId });
    if (shell.terminalDock.getSnapshot() === "aside") {
      panel.open({
        kind: PANEL_TERMINAL_KIND,
        key: PANEL_TERMINAL_KEY,
        params: {},
        reveal: true,
      });
    } else {
      shell.setBottomOpen(true);
    }
  };

  // Show active running background shell tasks persistently above the Composer input card.
  ctx.slots.register(
    {
      name: "composer.notice",
      id: "background-jobs",
      order: 20,
      store,
      inject: (): BackgroundJobsBarInjected => ({
        sources: {
          connection: host.connection,
          scope: panel.scopeSource,
        },
        formatDuration: (ms) => i18n.formatDuration(ms),
        onInspectJob: inspectJob,
        onKillJob: deps.killJob,
      }),
    },
    BackgroundJobsBar,
  );

  // Register bottom workbench terminal drawer (`workbench.bottom`).
  ctx.slots.register(
    {
      name: "workbench.bottom",
      inject: (): BottomTerminalInjected => ({
        sources: {
          bottomOpen: shell.bottomOpen,
          state: store,
          scope: panel.scopeSource,
          connection: host.connection,
          terminalDock: shell.terminalDock,
        },
        deps,
      }),
    },
    RegisteredBottomTerminal,
  );

  // Closing the right-aside terminal tab returns dock ownership to the bottom drawer so Ctrl+` immediately re-hosts PTYs.
  panel.registerBeforeClose(PANEL_TERMINAL_KIND, () => {
    if (shell.terminalDock.getSnapshot() === "aside") {
      shell.setTerminalDock("bottom");
    }
    return true;
  });

  // Register right-aside panel kind (`terminal.dock`) so users can dock terminal into the right panel or launch it.
  panel.registerKind({
    kind: PANEL_TERMINAL_KIND,
    icon: "SquareTerminal",
    title: () => i18n.t("terminal.title"),
    component: RegisteredAsideTerminal,
    deps,
    launcher: {
      id: "terminal-dock",
      order: 30,
      label: () => i18n.t("terminal.launcher"),
      defaultKey: PANEL_TERMINAL_KEY,
      defaultParams: () => {
        // Launching from right panel switches dock mode to aside seamlessly.
        if (shell.terminalDock.getSnapshot() !== "aside") {
          shell.setTerminalDock("aside");
          shell.setBottomOpen(false);
        }
        return {};
      },
    },
  });

  // Register settings section inside Settings -> "工作台".
  const defaultShellSource = settings.source("terminals.defaultShell");
  const agentShellSource = settings.source("tool-shell.preference");
  const autoBgMsSource = settings.source("tool-shell.autoBackgroundMs");
  const loadProfileSource = settings.source("tool-shell.loadProfile");
  const availableShellsSource = {
    getSnapshot: () => store.getSnapshot().shells,
    subscribe: (listener: () => void) => store.subscribe(listener),
  };
  ctx.slots.register(
    {
      name: "settings.workbench.section",
      id: "terminal-prefs",
      order: 20,
      inject: (): TerminalSettingsInjected => ({
        sources: {
          connection: host.connection,
          defaultShell: defaultShellSource,
          availableShells: availableShellsSource,
          agentShell: agentShellSource,
          autoBackgroundMs: autoBgMsSource,
          loadProfile: loadProfileSource,
          terminalDock: shell.terminalDock,
        },
        onSetDefaultShell: (pref) => settings.set("terminals.defaultShell", pref),
        onSetAgentShell: (pref) => settings.set("tool-shell.preference", pref),
        onSetAutoBackgroundMs: (ms) => settings.set("tool-shell.autoBackgroundMs", ms),
        onSetLoadProfile: (load) => settings.set("tool-shell.loadProfile", load),
        onSetTerminalDock: (dock) => toggleDock(dock),
      }),
    },
    TerminalSettingsSection,
  );
}
