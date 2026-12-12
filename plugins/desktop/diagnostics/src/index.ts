// Desktop plugin `diagnostics`: Problems panel tab, live File Tree & CM6 marker sync, AI fix quotes, and settings.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
// Type-only imports bring in `ctx.panel`, `ctx.files`, `ctx.projects`, `ctx.composer`, `ctx.settings`, and Host diagnostics protocol.
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-files";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-projects";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-slots";
import type { ProjectDiagnosticsSnapshot } from "@sokami/host-diagnostics/protocol";
import { watchRemoved } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { DiagnosticsSettingsSection } from "./components/diagnostics-settings-section.tsx";
import { ProblemsTab, type ProblemsTabActions, type ProblemsTabDeps } from "./components/problems-tab.tsx";
import type { DiagnosticsSettingsInjected } from "./entries.ts";
import {
  buildBatchDiagnosticsQuote,
  buildDiagnosticQuote,
  DIAGNOSTIC_QUOTE_LIMIT,
  toFileDiagnostics,
} from "./helpers.ts";
import { enUS } from "./locales/en-US.ts";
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
  i18n.register("en-US", enUS);

  const store = createDiagnosticsStore();
  const enabledSource = settings.source("diagnostics.enabled");
  let disposed = false;
  const projectSeq = new Map<ProjectId, number>();
  const bumpProjectSeq = (projectId: ProjectId): number => {
    const next = (projectSeq.get(projectId) ?? 0) + 1;
    projectSeq.set(projectId, next);
    return next;
  };
  ctx.effect(() => () => {
    disposed = true;
    projectSeq.clear();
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
  ctx.effect(() =>
    watchRemoved(
      projects.listSource,
      () => projects.list().map((project) => project.id),
      (id) => {
        bumpProjectSeq(id);
        store.actions.dropProject(id);
        files.clearProjectDiagnostics(id);
      },
    ),
  );

  const hydrateProject = async (projectId: ProjectId): Promise<void> => {
    if (disposed || host.connection.getSnapshot().state !== "connected") return;
    const seq = bumpProjectSeq(projectId);
    try {
      const [snapshot, { runners }] = await Promise.all([
        host.request("diagnostics/list", { projectId }),
        host.request("diagnostics/runners", { projectId }),
      ]);
      if (disposed || projectSeq.get(projectId) !== seq) return;
      applySnapshot(snapshot);
      store.actions.setRunners(projectId, runners);
    } catch (error) {
      if (!disposed && projectSeq.get(projectId) === seq) {
        logger.warn("failed to hydrate diagnostics", { projectId, error });
      }
    }
  };

  // Hydrate when switching projects or reconnecting (`host.onConnected` invokes immediately if already connected).
  const hydrateActiveScope = (): void => {
    const scope = panel.scopeSource.getSnapshot();
    if (scope.projectId !== null) void hydrateProject(scope.projectId);
  };
  ctx.effect(() => panel.scopeSource.subscribe(hydrateActiveScope));
  host.onConnected(() => {
    hydrateActiveScope();
  });

  // Live updates pushed by Host after `edit`/`write` hooks or `diagnostics/run`.
  host.onNotification("diagnostics/updated", (snapshot) => {
    bumpProjectSeq(snapshot.projectId);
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
      composer.addQuote(buildDiagnosticQuote(item, i18n.t));
      composer.focus();
      toast(i18n.t("diagnostics.toast.sentOne"));
    },
    sendAllErrorsToAi: (items) => {
      const errorCount = items.filter((item) => item.severity === "error").length;
      if (!errorCount) return;
      const count = Math.min(DIAGNOSTIC_QUOTE_LIMIT, errorCount);
      const quote = buildBatchDiagnosticsQuote(items, i18n.t);
      composer.addQuote(quote);
      composer.focus();
      toast(i18n.t("diagnostics.toast.sentBatch", { count, total: errorCount }));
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
          enabled: settings.source("diagnostics.enabled"),
          autoAfterEdit: settings.source("diagnostics.autoAfterEdit"),
          customCommand: settings.source("diagnostics.customCommand"),
        },
        onSetEnabled: (value) => settings.set("diagnostics.enabled", value),
        onSetAutoAfterEdit: (value) => settings.set("diagnostics.autoAfterEdit", value),
        onSetCustomCommand: (value) => settings.set("diagnostics.customCommand", value),
      }),
    },
    DiagnosticsSettingsSection,
  );
}
