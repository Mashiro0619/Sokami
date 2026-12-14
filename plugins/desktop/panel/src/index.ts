// Desktop plugin `panel`: per-project workbench tabs (`ctx.panel`), floating Overview Card, external IDE launcher, and workbench settings page.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId, SessionId } from "@sokami/contracts";
import type { ExternalIde } from "@sokami/desktop-native";
import type {} from "@sokami/desktop-projects";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type {} from "@sokami/desktop-subagents";
import type {} from "@sokami/host-changes/protocol";
import type {} from "@sokami/host-diagnostics/protocol";
import type {} from "@sokami/host-git/protocol";
import type {} from "@sokami/host-mcp/protocol";
import type {} from "@sokami/host-skills/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";
import type {} from "@sokami/host-workspace/protocol";
import { createStore, type Source } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { OpenInIdeButton } from "./components/open-in-ide-button.tsx";
import { OverviewCardButton } from "./components/overview-card-button.tsx";
import { PanelShell } from "./components/panel-shell.tsx";
import { WorkbenchSettingsPage } from "./components/workbench-settings-page.tsx";
import type {
  OpenInIdeInjected,
  OverviewCardInjected,
  PanelShellInjected,
  WorkbenchSettingsInjected,
} from "./entries.ts";
import { splitLegacyLayout, WindowLayouts } from "./layouts.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import {
  collectDescendantSessionIds,
  EMPTY_OVERVIEW,
  findLatestFamilyChangeTarget,
  type OverviewSnapshot,
  resolveRootSessionId,
  summarizeDiagnostics,
  summarizeGitStatus,
  summarizeMcp,
  summarizeSkills,
} from "./overview-data.ts";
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
import { createPanelModel, NEW_TAB_KEY, NEW_TAB_KIND, panelScopeId, retainScope } from "./store.ts";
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
  PanelUseSource,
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

function joinWorkspacePath(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") ? "\\" : "/";
  const cleanBase = base.replace(/[\\/]+$/, "");
  return [cleanBase, ...parts].join(sep);
}

function resolveActiveScope(ctx: Context, dataDir: string | null): PanelScope {
  const current = ctx.sessions.currentSource.getSnapshot().current;
  let projectId: ProjectId | null = null;
  let sessionId: SessionId | null = null;
  let worktreePath: string | null = null;
  if (current !== null) {
    if (current.kind === "new") {
      projectId = current.projectId;
    } else {
      sessionId = current.sessionId;
      const summary = ctx.sessions.get(current.sessionId);
      projectId = summary?.projectId ?? null;
      worktreePath = summary?.worktree?.path ? summary.worktree.path : null;
    }
  }
  if (projectId === null) {
    const workspacePath =
      sessionId !== null && dataDir !== null ? joinWorkspacePath(dataDir, "workspaces", sessionId) : null;
    return {
      scopeId: panelScopeId(null, sessionId),
      projectId: null,
      projectPath: null,
      projectName: null,
      workspacePath,
      sessionId,
    };
  }
  const project = ctx.projects.get(projectId);
  const projectPath = project?.path ?? null;
  return {
    scopeId: panelScopeId(projectId, sessionId, sessionId ? ctx.sessions.get(sessionId)?.worktree?.id : undefined),
    projectId,
    projectPath,
    projectName: project?.name ?? null,
    workspacePath: worktreePath ?? projectPath,
    sessionId,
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
  i18n.register("en-US", enUS);

  settings.define(PANEL_LAYOUT_KEY, { schema: panelLayoutSchema, default: {} });
  settings.define(PREFERRED_IDE_KEY, { schema: preferredIdeSchema, default: "" });
  settings.define(CUSTOM_IDE_COMMAND_KEY, { schema: customIdeCommandSchema, default: "" });

  const layoutSetting = settings.source(PANEL_LAYOUT_KEY);
  const preferredIdeSetting = settings.source(PREFERRED_IDE_KEY);
  const customCommandSetting = settings.source(CUSTOM_IDE_COMMAND_KEY);

  const asideOpenByScope = new Map<string, boolean>();
  let syncingScopeAside = false;
  let dataDir: string | null = null;

  const scopeIdFor: PanelServiceContract["scopeIdFor"] = (projectId, sessionId) =>
    panelScopeId(projectId, sessionId, sessionId ? sessions.get(sessionId)?.worktree?.id : undefined);
  const layouts = new WindowLayouts();
  ctx.effect(() => {
    const flushLayouts = () => {
      void layouts.flush().catch(() => {});
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushLayouts();
    };
    window.addEventListener("pagehide", flushLayouts);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flushLayouts);
      document.removeEventListener("visibilitychange", onVisibility);
      layouts.dispose();
    };
  });
  const layoutError = (error: unknown) => {
    logger.warn("window layout persistence failed", { error });
    toast.error(i18n.t("panel.layoutUnavailable"), { id: "panel.persistence" });
  };
  const model = createPanelModel({
    onReveal: () => {
      asideOpenByScope.set(model.scopeSource.getSnapshot().scopeId, true);
      shell.setAsideOpen(true);
    },
    onDismiss: () => {
      asideOpenByScope.set(model.scopeSource.getSnapshot().scopeId, false);
      shell.setAsideOpen(false);
    },
    onLayoutChanged: (id, layout) => {
      void layouts.save(id, layout).catch(layoutError);
    },
    logWarn: (message, fields) => logger.warn(message, fields),
  });
  let openInPreferredIdeImpl: (path: string, line?: number, col?: number) => void = () => {};
  new PanelService(ctx, model, scopeIdFor, (targetPath, line, col) => openInPreferredIdeImpl(targetPath, line, col));

  // Sync active scope from `ctx.sessions` and `ctx.projects`, remembering `asideOpen` per scope.
  const syncScope = (): void => {
    const prevScopeId = model.scopeSource.getSnapshot().scopeId;
    const next = resolveActiveScope(ctx, dataDir);
    const scopeChanged = prevScopeId !== next.scopeId;
    if (scopeChanged) {
      asideOpenByScope.set(prevScopeId, shell.asideOpen.getSnapshot());
    }
    model.setScope(next);
    if (scopeChanged && asideOpenByScope.has(next.scopeId)) {
      const remembered = asideOpenByScope.get(next.scopeId) ?? false;
      if (shell.asideOpen.getSnapshot() !== remembered) {
        syncingScopeAside = true;
        try {
          shell.setAsideOpen(remembered);
        } finally {
          syncingScopeAside = false;
        }
      }
    }
  };
  syncScope();
  void native
    .paths()
    .then((paths) => {
      if (!loaded) return;
      dataDir = paths.data;
      syncScope();
    })
    .catch(() => {});
  ctx.effect(() => {
    const offAside = shell.asideOpen.subscribe(() => {
      if (syncingScopeAside) return;
      asideOpenByScope.set(model.scopeSource.getSnapshot().scopeId, shell.asideOpen.getSnapshot());
    });
    const offCurrent = sessions.currentSource.subscribe(syncScope);
    const offSessions = sessions.listSource.subscribe(syncScope);
    const offProjects = projects.listSource.subscribe(() => {
      syncScope();
      if (projects.status === "ready") {
        const valid = new Set(projects.list().map((project) => project.id));
        model.pruneProjects(valid);
        for (const key of asideOpenByScope.keys()) {
          if (!retainScope(key, valid)) asideOpenByScope.delete(key);
        }
      }
    });
    const offProjectState = projects.stateSource.subscribe(() => {
      if (projects.status === "ready") {
        model.pruneProjects(new Set(projects.list().map((project) => project.id)));
      }
    });
    return () => {
      offAside();
      offCurrent();
      offSessions();
      offProjects();
      offProjectState();
    };
  });

  // Only the initial import in the primary window depends on Host settings and workspace identities.
  let loaded = true;
  const importReady = Promise.withResolvers<void>();
  const readLegacy = async () => {
    if (!loaded) return null;
    const check = () => {
      const legacy = layoutSetting.getSnapshot();
      if (
        settings.status.getSnapshot() === "failed" ||
        (legacy && (Object.keys(legacy).length === 0 || sessions.listStateSource.getSnapshot().status !== "loading"))
      )
        importReady.resolve();
    };
    const offSettings = settings.status.subscribe(check);
    const offSessions = sessions.listStateSource.subscribe(check);
    check();
    await importReady.promise;
    offSettings();
    offSessions();
    if (!loaded) return null;
    const legacy = layoutSetting.getSnapshot();
    if (!legacy || (Object.keys(legacy).length > 0 && sessions.listStateSource.getSnapshot().status !== "ready")) {
      layoutError(new Error("Legacy settings or session identities unavailable, deferring layout migration"));
      return null;
    }
    return splitLegacyLayout(legacy, (projectId, sessionId) => {
      const summary = sessions.get(sessionId);
      return summary?.projectId === projectId ? panelScopeId(projectId, sessionId, summary.worktree?.id) : null;
    });
  };
  void layouts
    .load(readLegacy)
    .then((saved) => {
      if (!loaded) return;
      model.hydrateLayout(saved);
      if (projects.status === "ready") model.pruneProjects(new Set(projects.list().map((project) => project.id)));
    })
    .catch((error) => {
      if (!loaded) return;
      layoutError(error);
      model.hydrateLayout({});
    });
  host.onNotification("session/removed", ({ sessionId }) => {
    model.removeScope(sessionId);
    asideOpenByScope.delete(sessionId);
  });

  // External IDE detection state.
  const idesStore = createStore<readonly ExternalIde[]>([]);
  const detectingStore = createStore<boolean>(false);
  ctx.effect(() => () => {
    loaded = false;
    importReady.resolve();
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

    const activeScope = model.scopeSource.getSnapshot();
    const activeWorkspacePath = activeScope.workspacePath ?? activeScope.projectPath;
    const openingFileInsideProject =
      options?.isDirectory !== true && activeWorkspacePath !== null && isFileInsideDir(activeWorkspacePath, targetPath);

    const launch = (): void => {
      native.ide
        .open({
          ideId: targetIdeId,
          path: openingFileInsideProject ? activeWorkspacePath : targetPath,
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

    // Standalone session scratch directories are created lazily on first open via `workspace/list`.
    if (
      options?.isDirectory === true &&
      activeScope.projectId === null &&
      activeScope.sessionId !== null &&
      targetPath === activeScope.workspacePath &&
      host.connection.getSnapshot().state === "connected"
    ) {
      void host
        .request("workspace/list", { projectId: null, sessionId: activeScope.sessionId, relPath: "" })
        .catch(() => {})
        .finally(launch);
      return;
    }
    launch();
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

  // Live snapshot backing the floating Overview Card.
  const overviewStore = createStore<OverviewSnapshot>(EMPTY_OVERVIEW);
  let overviewOpen = false;
  let lightOverviewGen = 0;
  let fullOverviewGen = 0;
  let diagnosticsGen = 0;
  let lastOverviewContextKey = "";

  /** Resolves the root main session that owns the Overview Card (matches the focused pane scope, never a child subagent). */
  const resolveOverviewRootSessionId = (): SessionId | null => {
    const activeTarget = sessions.currentSource.getSnapshot().current;
    const primaryTarget = sessions.panesSource.getSnapshot().primary.target;
    const candidate =
      activeTarget?.kind === "session"
        ? activeTarget.sessionId
        : primaryTarget?.kind === "session"
          ? primaryTarget.sessionId
          : null;
    return resolveRootSessionId(candidate, sessions.list());
  };

  const resolveOverviewFamilyIds = (rootId: SessionId | null): SessionId[] => {
    if (rootId === null) return [];
    return [rootId, ...collectDescendantSessionIds(rootId, sessions.list())];
  };

  const resolveActiveWorktreeCwd = (projectId: ProjectId): string | undefined => {
    const sessionId = resolveOverviewRootSessionId();
    if (sessionId === null) return undefined;
    const summary = sessions.get(sessionId);
    if (summary?.projectId !== projectId) return undefined;
    return summary.worktree?.path;
  };

  /** Immediately clears stale project/session slices whenever context changes or Host disconnects. */
  const sanitizeOverviewForContext = (sessionId: SessionId | null, projectId: ProjectId | null): OverviewSnapshot => {
    const prev = overviewStore.getSnapshot();
    const sessionChanged = prev.sessionId !== sessionId;
    const projectChanged = prev.projectId !== projectId;
    if (!sessionChanged && !projectChanged) return prev;
    const next: OverviewSnapshot = {
      ...prev,
      sessionId,
      projectId,
      ...(sessionChanged ? { subagents: [], git: null, diagnostics: null } : {}),
      ...(projectChanged ? { git: null, diagnostics: null, skills: null, mcp: null } : {}),
    };
    overviewStore.set(next);
    return next;
  };

  let sharedSubagentsSource: Source<readonly SubagentInfo[]> | null = null;

  const refreshOverview = (full: boolean): void => {
    if (!loaded) return;
    const sessionId = resolveOverviewRootSessionId();
    const scope = model.scopeSource.getSnapshot();
    const projectId = scope.projectId;
    if (host.connection.getSnapshot().state !== "connected") {
      lightOverviewGen += 1;
      fullOverviewGen += 1;
      overviewStore.set({ ...EMPTY_OVERVIEW, sessionId, projectId });
      return;
    }

    const base = sanitizeOverviewForContext(sessionId, projectId);
    const allSessions = sessions.list();
    const descendantIds = sessionId === null ? [] : collectDescendantSessionIds(sessionId, allSessions);

    const filterFamilySubagents = (subagents: readonly SubagentInfo[]): OverviewSnapshot["subagents"] => {
      if (sessionId === null) return [];
      // Include direct children and any nested descendants belonging to `sessionId`.
      const familySet = new Set<SessionId>([sessionId, ...descendantIds]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const sub of subagents) {
          if (familySet.has(sub.parentSessionId) && !familySet.has(sub.sessionId)) {
            familySet.add(sub.sessionId);
            grew = true;
          }
        }
      }
      return subagents.filter((sub) => sub.sessionId !== sessionId && familySet.has(sub.sessionId));
    };

    const subagentsPromise =
      sessionId === null
        ? Promise.resolve([] as OverviewSnapshot["subagents"])
        : sharedSubagentsSource !== null
          ? Promise.resolve(filterFamilySubagents(sharedSubagentsSource.getSnapshot()))
          : host
              .request("subagents/list", {})
              .then(({ subagents }) => filterFamilySubagents(subagents))
              .catch(() => [] as OverviewSnapshot["subagents"]);

    if (!full) {
      const gen = ++lightOverviewGen;
      void subagentsPromise.then((subagents) => {
        if (!loaded || gen !== lightOverviewGen) return;
        if (resolveOverviewRootSessionId() !== sessionId) return;
        const latest = overviewStore.getSnapshot();
        overviewStore.set({
          ...latest,
          sessionId,
          subagents,
        });
      });
      return;
    }

    const gen = ++fullOverviewGen;
    lightOverviewGen += 1;
    overviewStore.set({ ...base, loading: true, sessionId, projectId });

    const gitCwd = projectId === null ? undefined : resolveActiveWorktreeCwd(projectId);
    const gitPromise =
      projectId === null
        ? Promise.resolve(null)
        : host
            .request("git/status", { projectId, ...(gitCwd === undefined ? {} : { cwd: gitCwd }) })
            .then((status) => summarizeGitStatus(status))
            .catch(() => null);

    const diagnosticWatermark = diagnosticsGen;
    const diagnosticsPromise =
      projectId === null
        ? Promise.resolve(null)
        : host
            .request("diagnostics/list", { projectId, ...(sessionId && gitCwd ? { sessionId } : {}) })
            .then((snap) => summarizeDiagnostics(snap))
            .catch(() => null);

    const skillsPromise = host
      .request("skills/list", { projectId })
      .then((res) => summarizeSkills(res.skills))
      .catch(() => null);

    const mcpPromise = host
      .request("mcp/listServers", { projectId })
      .then((res) => summarizeMcp(res))
      .catch(() => null);

    void Promise.all([subagentsPromise, gitPromise, diagnosticsPromise, skillsPromise, mcpPromise]).then(
      ([subagents, git, diagnostics, skills, mcp]) => {
        if (!loaded || gen !== fullOverviewGen) return;
        if (resolveOverviewRootSessionId() !== sessionId) return;
        // Re-read authoritative `ctx.subagents.listSource` at commit time so slow git/mcp requests
        // never overwrite newer subagent updates written while `Promise.all` was in flight.
        const freshSubagents =
          sessionId !== null && sharedSubagentsSource !== null
            ? (() => {
                const latestDescendants = collectDescendantSessionIds(sessionId, sessions.list());
                const familySet = new Set<SessionId>([sessionId, ...latestDescendants]);
                const all = sharedSubagentsSource.getSnapshot();
                let grew = true;
                while (grew) {
                  grew = false;
                  for (const sub of all) {
                    if (familySet.has(sub.parentSessionId) && !familySet.has(sub.sessionId)) {
                      familySet.add(sub.sessionId);
                      grew = true;
                    }
                  }
                }
                return all.filter((sub) => sub.sessionId !== sessionId && familySet.has(sub.sessionId));
              })()
            : subagents;
        overviewStore.set({
          loading: false,
          sessionId,
          projectId,
          subagents: freshSubagents,
          git,
          diagnostics: diagnosticWatermark === diagnosticsGen ? diagnostics : overviewStore.getSnapshot().diagnostics,
          skills,
          mcp,
        });
      },
    );
  };

  const syncOverviewContext = (): void => {
    const sessionId = resolveOverviewRootSessionId();
    const projectId = model.scopeSource.getSnapshot().projectId;
    const familyCount = resolveOverviewFamilyIds(sessionId).length;
    const contextKey = `${sessionId ?? ""}\0${projectId ?? ""}\0${projectId ? (resolveActiveWorktreeCwd(projectId) ?? "") : ""}\0${familyCount}\0${overviewOpen ? "1" : "0"}`;
    if (contextKey === lastOverviewContextKey) return;
    lastOverviewContextKey = contextKey;
    refreshOverview(overviewOpen);
  };

  host.onConnected(() => {
    lastOverviewContextKey = "";
    syncOverviewContext();
  });
  ctx.effect(() =>
    host.connection.subscribe(() => {
      if (host.connection.getSnapshot().state !== "connected") {
        lastOverviewContextKey = "";
        lightOverviewGen += 1;
        fullOverviewGen += 1;
        overviewStore.set(EMPTY_OVERVIEW);
      }
    }),
  );
  ctx.plugin({
    name: "panel-subagents-sync",
    inject: ["subagents"],
    apply(inner: Context) {
      const src = inner.subagents.listSource;
      sharedSubagentsSource = src;
      if (loaded) refreshOverview(false);
      inner.effect(() => {
        const off = src.subscribe(() => {
          if (!loaded) return;
          refreshOverview(false);
        });
        return () => {
          off();
          if (sharedSubagentsSource === src) sharedSubagentsSource = null;
        };
      });
    },
  });

  host.onNotification("subagents/updated", ({ parentSessionId }) => {
    if (sharedSubagentsSource !== null && !overviewOpen) return;
    const rootId = resolveOverviewRootSessionId();
    if (rootId !== null && resolveOverviewFamilyIds(rootId).includes(parentSessionId)) {
      refreshOverview(overviewOpen);
    }
  });
  host.onNotification("diagnostics/updated", (snap) => {
    const scope = model.scopeSource.getSnapshot();
    if (
      overviewOpen &&
      snap.projectId === scope.projectId &&
      snap.workspacePath === (resolveActiveWorktreeCwd(snap.projectId) ?? scope.projectPath)
    ) {
      diagnosticsGen++;
      overviewStore.set({ ...overviewStore.getSnapshot(), diagnostics: summarizeDiagnostics(snap) });
    }
  });
  host.onNotification("skills/updated", () => {
    if (overviewOpen) refreshOverview(true);
  });
  host.onNotification("mcp/updated", () => {
    if (overviewOpen) refreshOverview(true);
  });
  ctx.effect(() =>
    sessions.currentSource.subscribe(() => {
      syncOverviewContext();
    }),
  );
  ctx.effect(() =>
    sessions.panesSource.subscribe(() => {
      syncOverviewContext();
    }),
  );
  ctx.effect(() =>
    sessions.listSource.subscribe(() => {
      syncOverviewContext();
    }),
  );
  ctx.effect(() =>
    model.scopeSource.subscribe(() => {
      syncOverviewContext();
    }),
  );

  let changesLaunchGen = 0;

  const launchPanelKind = (
    def: Parameters<PanelShellInjected["onLaunch"]>[0],
    scope: Parameters<PanelShellInjected["onLaunch"]>[1],
  ): void => {
    if (def.launcher === undefined) return;
    model.open({
      kind: def.kind,
      key: def.launcher.defaultKey,
      params: def.launcher.defaultParams(scope),
    });
  };

  /** Launches a panel kind; when opening `changes.review` with subagents present, resolves the newest family change turn on demand. */
  const launchWithFamilyReviewTarget = (
    def: Parameters<PanelShellInjected["onLaunch"]>[0],
    scope: Parameters<PanelShellInjected["onLaunch"]>[1],
  ): void => {
    launchPanelKind(def, scope);
    if (def.kind !== "changes.review" || host.connection.getSnapshot().state !== "connected") return;
    const rootId = resolveOverviewRootSessionId();
    if (rootId === null) return;
    const familyIds = resolveOverviewFamilyIds(rootId);
    if (familyIds.length <= 1) return;
    const gen = ++changesLaunchGen;
    void Promise.all(
      familyIds.map((sid) =>
        host
          .request("changes/listSession", { sessionId: sid })
          .then(({ turns }) => ({ turns }))
          .catch(() => ({ turns: [] as const })),
      ),
    ).then((entries) => {
      if (!loaded || gen !== changesLaunchGen) return;
      if (resolveOverviewRootSessionId() !== rootId) return;
      const target = findLatestFamilyChangeTarget(entries);
      if (target === null) return;
      if (!model.tabsSource.getSnapshot().some((tab) => tab.kind === "changes.review" && tab.key === "active")) return;
      model.updateTab("changes.review", "active", {
        params: { sessionId: target.sessionId, turnId: target.turnId },
      });
    });
  };

  const addProject = ctx.commands.state("projects.add");
  const chooseProject = async (scope: PanelScope): Promise<void> => {
    try {
      const result = await projects.pickAndAdd();
      if (!result || !loaded || model.scopeSource.getSnapshot().scopeId !== scope.scopeId) return;
      sessions.openNew(result.project.id);
      // Store notifications are coalesced. Bind to the new project before opening its file tree.
      syncScope();
      const next = model.scopeSource.getSnapshot();
      if (next.projectId !== result.project.id) return;
      const files = model.kindsSource.getSnapshot().find((def) => def.kind === "files.tree");
      if (files?.launcher && (files.launcher.enabled?.(next) ?? true)) launchPanelKind(files, next);
    } catch (error) {
      logger.warn("open workbench project failed", { error });
      toast.error(
        i18n.t("panel.chooseProjectFailed", { reason: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  ctx.slots.register(
    {
      name: "workbench.aside",
      inject: (): PanelShellInjected => ({
        sources: {
          asideOpen: shell.asideOpen,
          addProject,
          scope: model.scopeSource,
          tabs: model.tabsSource,
          activeTab: model.activeTabSource,
          kinds: model.kindsSource,
        },
        onActivate: (kind, key) => model.activate(kind, key),
        onFocusTab: (kind, key) => model.open({ kind, key, reveal: true }),
        onNewTab: () => model.open({ kind: NEW_TAB_KIND, key: NEW_TAB_KEY, reveal: true }),
        onCloseTab: (kind, key) => void model.close(kind, key),
        onUpdateTab: (kind, key, patch) => model.updateTab(kind, key, patch),
        onLaunch: launchWithFamilyReviewTarget,
        onOpenPreferredIde: (projectPath) => openProjectInIde(projectPath),
        onChooseProject: (scope) => void chooseProject(scope),
      }),
    },
    PanelShell,
  );

  ctx.slots.register(
    {
      name: "workbench.main.actions",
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
          const activeScope = model.scopeSource.getSnapshot();
          const reveal = (): void => {
            native.shell.showItemInFolder(projectPath).catch((error: unknown) => {
              logger.warn("reveal project folder failed", { projectPath, error });
            });
          };
          if (
            activeScope.projectId === null &&
            activeScope.sessionId !== null &&
            projectPath === activeScope.workspacePath &&
            host.connection.getSnapshot().state === "connected"
          ) {
            void host
              .request("workspace/list", { projectId: null, sessionId: activeScope.sessionId, relPath: "" })
              .catch(() => {})
              .finally(reveal);
            return;
          }
          reveal();
        },
        onSaveAsProject: (workspacePath) => {
          const activeScope = model.scopeSource.getSnapshot();
          const isStandalone = activeScope.projectId === null && activeScope.sessionId !== null;
          if (isStandalone && host.connection.getSnapshot().state !== "connected") {
            toast.error(i18n.t("panel.settings.disconnected"));
            return;
          }
          const run = async (): Promise<void> => {
            if (isStandalone && activeScope.sessionId !== null) {
              const targetPath = await native.dialog.pickFolder({
                title: i18n.t("panel.ide.pickSaveProjectDir"),
              });
              if (targetPath === null) return;
              const exported = await host.request("workspace/exportSession", {
                sessionId: activeScope.sessionId,
                targetPath,
              });
              const { project } = await projects.add(exported.path);
              toast(i18n.t("panel.ide.savedAsProject", { name: project.name }));
              return;
            }
            const { project } = await projects.add(workspacePath);
            toast(i18n.t("panel.ide.savedAsProject", { name: project.name }));
          };
          void run().catch((error: unknown) => {
            const reason = error instanceof Error ? error.message : String(error);
            toast.error(i18n.t("panel.ide.saveAsProjectFailed", { reason }));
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
      name: "workbench.main.actions",
      id: "overview-card",
      order: 30,
      inject: (): OverviewCardInjected => ({
        sources: {
          scope: model.scopeSource,
          kinds: model.kindsSource,
          overview: overviewStore,
        },
        onOpenChange: (open) => {
          overviewOpen = open;
          if (open) refreshOverview(true);
        },
        onLaunch: launchWithFamilyReviewTarget,
        onOpenSession: (sessionId) => {
          shell.showView("workbench");
          sessions.open(sessionId);
        },
        onOpenSettingsPage: (page) => {
          void ctx.commands.run("settings.open", { page });
        },
      }),
    },
    OverviewCardButton,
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
