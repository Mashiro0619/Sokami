// Desktop plugin `diagnostics`: Problems panel tab, live File Tree & CM6 marker sync, AI fix quotes, and settings.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
// Type-only imports bring in `ctx.panel`, `ctx.files`, `ctx.projects`, `ctx.composer`, `ctx.settings`, and Host diagnostics/lsp protocols.
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-files";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-projects";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-slots";
import type { ProjectDiagnosticsSnapshot } from "@sokami/host-diagnostics/protocol";
import type {} from "@sokami/host-lsp/protocol";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { DiagnosticsSettingsSection } from "./components/diagnostics-settings-section.tsx";
import { ProblemsTab, type ProblemsTabActions, type ProblemsTabDeps } from "./components/problems-tab.tsx";
import type { DiagnosticsSettingsInjected } from "./entries.ts";
import { buildBatchDiagnosticsQuote, buildDiagnosticQuote, toFileDiagnostics } from "./helpers.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createDiagnosticsStore } from "./store.ts";

export { buildBatchDiagnosticsQuote, buildDiagnosticQuote, filterDiagnostics, toFileDiagnostics } from "./helpers.ts";

export const name = "diagnostics";
export const inject = ["host", "panel", "files", "projects", "composer", "settings", "slots", "i18n"];

export const Config = z.strictObject({});

const PROBLEMS_TAB_KIND = "diagnostics.problems";
const PROBLEMS_TAB_KEY = "problems";

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const panel = ctx.panel;
  const files = ctx.files;
  const projects = ctx.projects;
  const composer = ctx.composer;
  const settings = ctx.settings;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);

  const store = createDiagnosticsStore();
  const enabledSource = settings.source("diagnostics.enabled");
  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
  });

  const clearAllDisplayedDiagnostics = (): void => {
    const projectIds = new Set<ProjectId>(Object.keys(store.getSnapshot().byProject) as ProjectId[]);
    const activeProject = panel.scopeSource.getSnapshot().projectId;
    if (activeProject !== null) projectIds.add(activeProject);
    for (const project of projects.list()) projectIds.add(project.id);
    for (const pid of projectIds) files.clearProjectDiagnostics(pid);
    store.actions.clearAllSnapshots();
  };

  const applySnapshot = (snapshot: ProjectDiagnosticsSnapshot): void => {
    if (disposed) return;
    if (enabledSource.getSnapshot() === false) {
      files.clearProjectDiagnostics(snapshot.projectId);
      return;
    }
    store.actions.setSnapshot(snapshot);
    files.setProjectDiagnostics(snapshot.projectId, toFileDiagnostics(snapshot.items));
  };

  // Immediately clear stale tree badges & CM6 markers when `diagnostics.enabled` is turned off.
  ctx.effect(() =>
    enabledSource.subscribe(() => {
      if (enabledSource.getSnapshot() === false) {
        clearAllDisplayedDiagnostics();
      } else {
        hydrateActiveScope();
      }
    }),
  );

  // Drop cached diagnostics & editor markers when a project is removed.
  ctx.effect(() => {
    let known = new Set<ProjectId>(projects.list().map((project) => project.id));
    return projects.listSource.subscribe(() => {
      const now = new Set<ProjectId>(projects.list().map((project) => project.id));
      for (const id of known) {
        if (!now.has(id)) {
          store.actions.dropProject(id);
          files.clearProjectDiagnostics(id);
        }
      }
      known = now;
    });
  });

  const hydrateProject = async (projectId: ProjectId): Promise<void> => {
    if (host.connection.getSnapshot().state !== "connected") return;
    try {
      const [snapshot, { runners }] = await Promise.all([
        host.request("diagnostics/list", { projectId }),
        host.request("diagnostics/runners", { projectId }),
      ]);
      if (disposed) return;
      applySnapshot(snapshot);
      store.actions.setRunners(projectId, runners);
    } catch (error) {
      if (!disposed) logger.warn("failed to hydrate diagnostics", { projectId, error });
    }
  };

  // Hydrate when switching projects or reconnecting.
  const hydrateActiveScope = (): void => {
    const scope = panel.scopeSource.getSnapshot();
    if (scope.projectId !== null) void hydrateProject(scope.projectId);
  };
  hydrateActiveScope();
  ctx.effect(() => panel.scopeSource.subscribe(hydrateActiveScope));
  host.onConnected(() => {
    hydrateActiveScope();
  });

  // Live updates pushed by Host after `edit`/`write` hooks or `diagnostics/run`.
  host.onNotification("diagnostics/updated", (snapshot) => {
    applySnapshot(snapshot);
  });

  const actions: ProblemsTabActions = {
    hydrate: hydrateProject,
    runCheck: async (projectId) => {
      const snapshot = await host.request("diagnostics/run", { projectId });
      applySnapshot(snapshot);
      return snapshot;
    },
    setProjectTrust: async (projectId, trusted) => {
      const snapshot = await host.request("diagnostics/setProjectTrust", { projectId, trusted });
      applySnapshot(snapshot);
      return snapshot;
    },
    openLocation: (projectId, item) => {
      files.openFile(projectId, item.relPath, {
        line: item.line,
        ...(item.col !== undefined ? { col: item.col } : {}),
        reveal: true,
      });
    },
    sendOneToAi: (item) => {
      composer.addQuote(buildDiagnosticQuote(item));
      composer.focus();
      toast(i18n.t("diagnostics.toast.sentOne"));
    },
    sendAllErrorsToAi: (items) => {
      const errorCount = items.filter((item) => item.severity === "error").length;
      const count = Math.min(20, errorCount || items.length);
      const quote = buildBatchDiagnosticsQuote(items, i18n.t("diagnostics.quote.batchLabel", { count }));
      composer.addQuote(quote);
      composer.focus();
      toast(i18n.t("diagnostics.toast.sentBatch", { count }));
    },
  };

  const deps: ProblemsTabDeps = {
    store,
    connectionSource: host.connection,
    t: i18n.t,
    actions,
  };

  panel.registerKind({
    kind: PROBLEMS_TAB_KIND,
    icon: "AlertTriangle",
    title: () => i18n.t("diagnostics.panel.title"),
    component: ProblemsTab,
    deps,
    launcher: {
      id: "diagnostics-problems",
      order: 40,
      label: () => i18n.t("diagnostics.panel.launcher"),
      defaultKey: PROBLEMS_TAB_KEY,
      defaultParams: (scope) => (scope.projectId !== null ? { projectId: scope.projectId } : {}),
      enabled: (scope) => scope.projectId !== null,
    },
  });

  ctx.slots.register(
    {
      name: "settings.workbench.section",
      id: "diagnostics-settings",
      order: 30,
      inject: (): DiagnosticsSettingsInjected => ({
        sources: {
          connection: host.connection,
          scope: panel.scopeSource,
          enabled: settings.source("diagnostics.enabled"),
          autoAfterEdit: settings.source("diagnostics.autoAfterEdit"),
          customCommand: settings.source("diagnostics.customCommand"),
          lspEnabled: settings.source("lsp.enabled"),
          lspServers: settings.source("lsp.servers"),
        },
        onSetEnabled: (value) => settings.set("diagnostics.enabled", value),
        onSetAutoAfterEdit: (value) => settings.set("diagnostics.autoAfterEdit", value),
        onSetCustomCommand: (value) => settings.set("diagnostics.customCommand", value),
        onSetLspEnabled: (value) => settings.set("lsp.enabled", value),
        onSetLspServers: (value) => settings.set("lsp.servers", value),
        onFetchLspStatus: (projectId) => host.request("lsp/status", { projectId }),
        onRestartLsp: (projectId) => host.request("lsp/restart", { projectId }),
      }),
    },
    DiagnosticsSettingsSection,
  );
}
