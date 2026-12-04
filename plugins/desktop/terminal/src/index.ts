// Desktop plugin `terminal`: lazy xterm.js multi-tab PTY terminal (bottom drawer + aside panel) and background jobs view.

import type { Context } from "@deepseek-ai/cordis";
import type { BackgroundJobId } from "@sokami/contracts";
// Type only: brings in `ctx.native`, `ctx.panel`, `ctx.shell`, `composer.notice`, `terminal/*`, and `shell/*` contracts.
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-native";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type { TerminalDock } from "@sokami/desktop-shell";
import type {} from "@sokami/host-terminals/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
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
import { zhCN } from "./locales/zh-CN.ts";
import { createTerminalDataBus, createTerminalStore, terminalScopeKey } from "./store.ts";

export const name = "terminal";
export const inject = ["host", "shell", "panel", "native", "settings", "slots", "i18n"];

export const Config = z.strictObject({});

const PANEL_TERMINAL_KIND = "terminal.dock";
const PANEL_TERMINAL_KEY = "dock";

function RegisteredBottomTerminal({ closeBottom, useBottomOpen, deps }: BottomTerminalProps) {
  const bottomOpen = useBottomOpen();
  return createElement(TerminalWorkspace, {
    hostLocation: "bottom",
    visible: bottomOpen,
    onCloseDrawer: closeBottom,
    deps,
  });
}

function RegisteredAsideTerminal({ active, deps }: PanelTabComponentProps & { readonly deps: TerminalWorkspaceDeps }) {
  return createElement(TerminalWorkspace, {
    hostLocation: "aside",
    visible: active,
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

  const store = createTerminalStore();
  const dataBus = createTerminalDataBus();
  const autoSpawnedScopes = new Set<string>();
  let jobEventSeq = 0;
  let latestJobsSyncId = 0;
  const liveJobOverrides = new Map<BackgroundJobId, { seq: number; job: BackgroundJobInfo }>();
  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
  });

  const refreshAll = (): void => {
    if (host.connection.getSnapshot().state !== "connected") return;
    void host
      .request("terminal/list", {})
      .then(({ terminals }) => {
        if (!disposed) store.actions.setTerminals(terminals);
      })
      .catch((error: unknown) => {
        if (!disposed) logger.warn("terminal/list failed", { error });
      });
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
        // Preserve any live `shell/jobUpdated` push that arrived while `shell/listJobs` was in-flight.
        for (const [id, entry] of liveJobOverrides) {
          if (entry.seq > startedAtSeq) merged.set(id, entry.job);
          else liveJobOverrides.delete(id);
        }
        store.actions.setJobs([...merged.values()]);
      })
      .catch(() => {});
  };

  refreshAll();
  host.onConnected(() => refreshAll());

  host.onNotification("terminal/data", ({ terminalId, data }) => {
    dataBus.emit(terminalId, data);
  });
  host.onNotification("terminal/updated", ({ terminal }) => {
    store.actions.upsertTerminal(terminal);
  });
  host.onNotification("shell/jobUpdated", ({ job }) => {
    jobEventSeq += 1;
    liveJobOverrides.set(job.id, { seq: jobEventSeq, job });
    store.actions.upsertJob(job);
  });
  host.onNotification("shell/jobRemoved", ({ jobId }) => {
    liveJobOverrides.delete(jobId);
    store.actions.removeJob(jobId);
  });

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
      void panel.close(PANEL_TERMINAL_KIND, PANEL_TERMINAL_KEY);
      shell.setBottomOpen(true);
    }
  };

  ctx.effect(() =>
    shell.registerAsideTerminalToggle(() => {
      const asideIsOpen = shell.asideOpen.getSnapshot();
      const activeKind = panel.activeTabSource.getSnapshot()?.kind;
      if (asideIsOpen && activeKind === PANEL_TERMINAL_KIND) {
        shell.setAsideOpen(false);
        return;
      }
      panel.open({
        kind: PANEL_TERMINAL_KIND,
        key: PANEL_TERMINAL_KEY,
        params: {},
        reveal: true,
      });
    }),
  );

  const deps: TerminalWorkspaceDeps = {
    store,
    dataBus,
    autoSpawnedScopes,
    scopeSource: panel.scopeSource,
    connectionSource: host.connection,
    terminalDockSource: shell.terminalDock,
    bottomOpenSource: shell.bottomOpen,
    t: i18n.t,
    createTerminal: async (projectId, preferredShell, sessionId) => {
      try {
        const { terminal } = await host.request("terminal/create", {
          projectId,
          ...(sessionId !== undefined && sessionId !== null ? { sessionId } : {}),
          ...(preferredShell !== undefined ? { shell: preferredShell } : {}),
        });
        store.actions.upsertTerminal(terminal);
        store.actions.setActive(terminalScopeKey(projectId), { kind: "pty", id: terminal.id });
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
      store.actions.upsertTerminal(res.terminal);
      return { snapshot: res.snapshot };
    },
    writeTerminal: (terminalId, data) => {
      void host.request("terminal/write", { terminalId, data }).catch(() => {});
    },
    resizeTerminal: (terminalId, cols, rows) => {
      void host.request("terminal/resize", { terminalId, cols, rows }).catch(() => {});
    },
    killTerminal: async (terminalId) => {
      await host.request("terminal/kill", { terminalId }).catch(() => {});
    },
    closeTerminal: async (terminalId) => {
      store.actions.removeTerminal(terminalId);
      await host.request("terminal/close", { terminalId }).catch(() => {});
    },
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
      store.actions.removeJob(jobId);
      liveJobOverrides.delete(jobId);
      await host.request("shell/dismissJob", { jobId }).catch(() => {});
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
    const scopeKey = terminalScopeKey(panel.scopeSource.getSnapshot().projectId);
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
        sources: { bottomOpen: shell.bottomOpen },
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
