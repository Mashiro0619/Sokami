// Desktop plugin `panel`: per-project workbench tabs (`ctx.panel`), external IDE titlebar launcher, and workbench settings page.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
import type { ExternalIde } from "@sokami/desktop-native";
import type {} from "@sokami/desktop-projects";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { OpenInIdeButton } from "./components/open-in-ide-button.tsx";
import { PanelShell } from "./components/panel-shell.tsx";
import { WorkbenchSettingsPage } from "./components/workbench-settings-page.tsx";
import type { OpenInIdeInjected, PanelShellInjected, WorkbenchSettingsInjected } from "./entries.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { PanelService } from "./service.ts";
import {
  CUSTOM_IDE_COMMAND_KEY,
  customIdeCommandSchema,
  PANEL_LAYOUT_KEY,
  PREFERRED_IDE_KEY,
  panelLayoutSchema,
  preferredIdeSchema,
} from "./settings.ts";
import { WORKBENCH_SETTINGS_CHILDREN } from "./slots.ts";
import { createPanelModel } from "./store.ts";
import type { PanelScope, PanelService as PanelServiceContract } from "./types.ts";

export type {
  OpenPanelTabOptions,
  PanelBeforeCloseGuard,
  PanelIconName,
  PanelKindDefinition,
  PanelLauncherDefinition,
  PanelScope,
  PanelScopeId,
  PanelService,
  PanelTab,
  PanelTabComponentProps,
  PanelTabPatch,
  StoredPanelKindDefinition,
} from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    panel: PanelServiceContract;
  }
}

export const name = "panel";
export const inject = ["host", "shell", "sessions", "projects", "native", "settings", "slots", "commands", "i18n"];

export const Config = z.strictObject({});

const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/;

function normalizeSlashPath(p: string): string {
  return p.replaceAll("\\", "/").replace(/\/+$/, "");
}

function isFileInsideDir(dirPath: string, candidatePath: string): boolean {
  const d = normalizeSlashPath(dirPath).toLowerCase();
  const c = normalizeSlashPath(candidatePath).toLowerCase();
  return c.length > d.length && c.startsWith(`${d}/`);
}

function resolveActiveScope(ctx: Context): PanelScope {
  const current = ctx.sessions.currentSource.getSnapshot().current;
  let projectId: ProjectId | null = null;
  if (current !== null) {
    if (current.kind === "new") {
      projectId = current.projectId;
    } else {
      projectId = ctx.sessions.get(current.sessionId)?.projectId ?? null;
    }
  }
  if (projectId === null) {
    return { scopeId: "global", projectId: null, projectPath: null, projectName: null };
  }
  const project = ctx.projects.get(projectId);
  return {
    scopeId: projectId,
    projectId,
    projectPath: project?.path ?? null,
    projectName: project?.name ?? null,
  };
}

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const shell = ctx.shell;
  const sessions = ctx.sessions;
  const projects = ctx.projects;
  const native = ctx.native;
  const settings = ctx.settings;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);

  settings.define(PANEL_LAYOUT_KEY, { schema: panelLayoutSchema, default: {} });
  settings.define(PREFERRED_IDE_KEY, { schema: preferredIdeSchema, default: "" });
  settings.define(CUSTOM_IDE_COMMAND_KEY, { schema: customIdeCommandSchema, default: "" });

  const layoutSetting = settings.source(PANEL_LAYOUT_KEY);
  const preferredIdeSetting = settings.source(PREFERRED_IDE_KEY);
  const customCommandSetting = settings.source(CUSTOM_IDE_COMMAND_KEY);

  const model = createPanelModel({
    onReveal: () => shell.setAsideOpen(true),
    onLayoutChanged: (layout) => {
      settings.set(PANEL_LAYOUT_KEY, layout).catch((error: unknown) => {
        logger.warn("panel layout not saved", { error });
      });
    },
    logWarn: (message, fields) => logger.warn(message, fields),
  });
  let openInPreferredIdeImpl: (path: string, line?: number, col?: number) => void = () => {};
  new PanelService(ctx, model, (targetPath, line, col) => openInPreferredIdeImpl(targetPath, line, col));

  // Sync active scope from `ctx.sessions` and `ctx.projects`.
  const syncScope = (): void => {
    model.setScope(resolveActiveScope(ctx));
  };
  syncScope();
  ctx.effect(() => {
    const offCurrent = sessions.currentSource.subscribe(syncScope);
    const offSessions = sessions.listSource.subscribe(syncScope);
    const offProjects = projects.listSource.subscribe(() => {
      syncScope();
      if (projects.status === "ready") {
        model.pruneProjects(new Set(projects.list().map((project) => project.id)));
      }
    });
    const offProjectState = projects.stateSource.subscribe(() => {
      if (projects.status === "ready") {
        model.pruneProjects(new Set(projects.list().map((project) => project.id)));
      }
    });
    return () => {
      offCurrent();
      offSessions();
      offProjects();
      offProjectState();
    };
  });

  // Hydrate saved per-project tab layout once when settings arrive.
  const tryHydrate = (): void => {
    const saved = layoutSetting.getSnapshot();
    if (saved !== undefined) {
      model.hydrateLayout(saved);
      if (projects.status === "ready") {
        model.pruneProjects(new Set(projects.list().map((project) => project.id)));
      }
    }
  };
  tryHydrate();
  ctx.effect(() => layoutSetting.subscribe(tryHydrate));

  // External IDE detection state.
  const idesStore = createStore<readonly ExternalIde[]>([]);
  const detectingStore = createStore<boolean>(false);
  let loaded = true;
  ctx.effect(() => () => {
    loaded = false;
  });

  const refreshIdes = (refresh = false): void => {
    if (detectingStore.getSnapshot()) return;
    detectingStore.set(true);
    native.ide
      .detect(refresh ? { refresh: true } : undefined)
      .then(
        (list) => {
          if (loaded) idesStore.set(list);
        },
        (error: unknown) => {
          logger.warn("external ide detection failed", { error });
        },
      )
      .finally(() => {
        if (loaded) detectingStore.set(false);
      });
  };
  refreshIdes(false);

  const formatIdeError = (error: unknown): string => {
    const raw = (error instanceof Error ? error.message : String(error)).replace(IPC_ERROR_PREFIX, "").trim();
    if (raw === "sokami.ide.not_found") return i18n.t("panel.ide.errorNotFound");
    if (raw === "sokami.ide.target_missing") return i18n.t("panel.ide.errorTargetMissing");
    if (raw === "sokami.ide.invalid_custom_command") return i18n.t("panel.ide.errorInvalidCustom");
    return i18n.t("panel.ide.openFailed", { reason: raw });
  };

  const openTargetInIde = (
    targetPath: string,
    options?: { explicitIdeId?: string; line?: number; col?: number; isDirectory?: boolean },
  ): void => {
    const explicitIdeId = options?.explicitIdeId;
    const preferred = preferredIdeSetting.getSnapshot() ?? "";
    const customCmd = (customCommandSetting.getSnapshot() ?? "").trim();
    const ides = idesStore.getSnapshot();
    const targetIdeId = explicitIdeId ?? (preferred !== "" ? preferred : (ides[0]?.id ?? ""));

    if (targetIdeId === "") {
      native.shell.showItemInFolder(targetPath).catch((error: unknown) => {
        logger.warn("reveal path failed", { targetPath, error });
      });
      return;
    }

    // Remember user's explicit dropdown choice as the preferred IDE when connected.
    if (
      explicitIdeId !== undefined &&
      explicitIdeId !== preferred &&
      host.connection.getSnapshot().state === "connected"
    ) {
      settings.set(PREFERRED_IDE_KEY, explicitIdeId).catch((error: unknown) => {
        logger.warn("preferred ide not saved", { error });
      });
    }

    const activeProjectPath = model.scopeSource.getSnapshot().projectPath;
    const openingFileInsideProject =
      options?.isDirectory !== true && activeProjectPath !== null && isFileInsideDir(activeProjectPath, targetPath);

    native.ide
      .open({
        ideId: targetIdeId,
        path: openingFileInsideProject ? activeProjectPath : targetPath,
        ...(openingFileInsideProject ? { file: targetPath } : {}),
        ...(options?.line !== undefined ? { line: options.line } : {}),
        ...(options?.col !== undefined ? { column: options.col } : {}),
        ...(targetIdeId === "custom" ? { customCommand: customCmd } : {}),
      })
      .catch((error: unknown) => {
        logger.warn("open in external ide failed", { ideId: targetIdeId, targetPath, error });
        toast.error(formatIdeError(error));
      });
  };
  openInPreferredIdeImpl = (targetPath, line, col) =>
    openTargetInIde(targetPath, {
      ...(line !== undefined ? { line } : {}),
      ...(col !== undefined ? { col } : {}),
    });

  const openProjectInIde = (projectPath: string, explicitIdeId?: string): void =>
    openTargetInIde(projectPath, {
      isDirectory: true,
      ...(explicitIdeId !== undefined ? { explicitIdeId } : {}),
    });

  ctx.slots.register(
    {
      name: "workbench.aside",
      inject: (): PanelShellInjected => ({
        sources: {
          scope: model.scopeSource,
          tabs: model.tabsSource,
          activeTab: model.activeTabSource,
          kinds: model.kindsSource,
        },
        onActivate: (kind, key) => model.activate(kind, key),
        onCloseTab: (kind, key) => void model.close(kind, key),
        onUpdateTab: (kind, key, patch) => model.updateTab(kind, key, patch),
        onLaunch: (def, scope) => {
          if (def.launcher === undefined) return;
          model.open({
            kind: def.kind,
            key: def.launcher.defaultKey,
            params: def.launcher.defaultParams(scope),
          });
        },
        onOpenPreferredIde: (projectPath) => openProjectInIde(projectPath),
      }),
    },
    PanelShell,
  );

  ctx.slots.register(
    {
      name: "shell.titlebar.end",
      id: "open-in-ide",
      order: 10,
      inject: (): OpenInIdeInjected => ({
        sources: {
          scope: model.scopeSource,
          ides: idesStore,
          detecting: detectingStore,
          preferredIde: preferredIdeSetting,
          customCommand: customCommandSetting,
        },
        onOpenProject: (projectPath, ideId) => openProjectInIde(projectPath, ideId),
        onRevealFolder: (projectPath) => {
          native.shell.showItemInFolder(projectPath).catch((error: unknown) => {
            logger.warn("reveal project folder failed", { projectPath, error });
          });
        },
        onRefreshIdes: () => refreshIdes(true),
        onOpenWorkbenchSettings: () => void ctx.commands.run("settings.open", { page: "workbench" }),
      }),
    },
    OpenInIdeButton,
  );

  ctx.slots.register(
    {
      name: "settings.page",
      key: "workbench",
      order: 22,
      children: WORKBENCH_SETTINGS_CHILDREN,
      meta: {
        title: "panel.settings.title",
        icon: "PanelRight",
        keywords: "panel.settings.keywords",
      },
      inject: (): WorkbenchSettingsInjected => ({
        sources: {
          connection: host.connection,
          ides: idesStore,
          detecting: detectingStore,
          preferredIde: preferredIdeSetting,
          customCommand: customCommandSetting,
        },
        onSelectPreferredIde: (ideId) => settings.set(PREFERRED_IDE_KEY, ideId),
        onSaveCustomCommand: (command) => settings.set(CUSTOM_IDE_COMMAND_KEY, command),
        onRefreshIdes: () => refreshIdes(true),
      }),
    },
    WorkbenchSettingsPage,
  );
}
