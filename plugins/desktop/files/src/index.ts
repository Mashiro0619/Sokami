// Desktop plugin `files`: project file tree, CodeMirror 6 light editor, and `ctx.files` service.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
// Type only: brings in `ctx.composer`, `ctx.native`, `ctx.panel`, `ctx.projects`, and `workspace/*` RPCs.
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-native";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-projects";
import type {} from "@sokami/desktop-shell";
import type {} from "@sokami/host-workspace/protocol";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import type {} from "./commands.ts";
import { CodeEditorTab, type CodeEditorTabDeps } from "./components/code-editor-tab.tsx";
import { FileTreeTab, type FileTreeTabDeps } from "./components/file-tree-tab.tsx";
import { zhCN } from "./locales/zh-CN.ts";
import { FilesService } from "./service.ts";
import { createFilesStore } from "./store.ts";
import {
  buildCodeSelectionQuote,
  editorTabKey,
  type FilesService as FilesServiceContract,
  type OpenWorkspaceFileOptions,
} from "./types.ts";

export type {
  FileDiagnosticItem,
  FileDiagnosticSeverity,
  FilesService,
  OpenWorkspaceFileOptions,
} from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    files: FilesServiceContract;
  }
}

export const name = "files";
export const inject = ["host", "panel", "composer", "projects", "native", "commands", "i18n"];

export const Config = z.strictObject({});

const TREE_TAB_KIND = "files.tree";
const TREE_TAB_KEY = "root";
const EDITOR_TAB_KIND = "files.editor";

function basenameOf(relPath: string): string {
  const clean = relPath.replaceAll("\\", "/");
  const idx = clean.lastIndexOf("/");
  return idx === -1 ? clean : clean.slice(idx + 1);
}

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const panel = ctx.panel;
  const composer = ctx.composer;
  const projects = ctx.projects;
  const native = ctx.native;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);

  const store = createFilesStore();
  const dirtyCloseResolvers = new Map<string, (allow: boolean) => void>();

  const resolveDirtyClose = (tabKey: string, allow: boolean): void => {
    if (store.getSnapshot().pendingClose?.tabKey === tabKey) {
      store.actions.setPendingClose(null);
    }
    const resolve = dirtyCloseResolvers.get(tabKey);
    if (resolve !== undefined) {
      dirtyCloseResolvers.delete(tabKey);
      resolve(allow);
    }
  };

  ctx.effect(() => () => {
    for (const resolve of dirtyCloseResolvers.values()) resolve(false);
    dirtyCloseResolvers.clear();
  });

  const openFile = (projectId: ProjectId, relPath: string, options?: OpenWorkspaceFileOptions): void => {
    const normalizedRel = relPath.replaceAll("\\", "/").replace(/^\/+/, "");
    const key = editorTabKey(projectId, normalizedRel);
    const title = basenameOf(normalizedRel) || normalizedRel;
    panel.open({
      kind: EDITOR_TAB_KIND,
      key,
      title,
      params: { projectId, relPath: normalizedRel },
      scopeId: projectId,
      reveal: options?.reveal ?? true,
    });
    if (options?.line !== undefined) {
      store.actions.requestJump(key, options.line, options.col ?? 1);
    }
  };

  const openTree = (projectId?: ProjectId, focusSearch = false): void => {
    const scopeId = projectId ?? panel.scopeSource.getSnapshot().scopeId;
    panel.open({
      kind: TREE_TAB_KIND,
      key: TREE_TAB_KEY,
      params: {},
      scopeId,
      reveal: true,
    });
    if (focusSearch) store.actions.requestSearchFocus();
  };

  new FilesService(ctx, {
    openFile,
    openTree,
    setProjectDiagnostics: (projectId, items) => store.actions.setProjectDiagnostics(projectId, items),
    clearProjectDiagnostics: (projectId) => store.actions.clearProjectDiagnostics(projectId),
  });

  // Forward Host `workspace/changed` notifications into the store so trees and open editors stay fresh.
  host.onNotification("workspace/changed", ({ projectId, dirs, paths }) => {
    store.actions.bumpWorkspaceChanged(projectId, paths, dirs);
  });

  // Drop project cache when a project is removed.
  ctx.effect(() => {
    let known = new Set<ProjectId>(projects.list().map((project) => project.id));
    return projects.listSource.subscribe(() => {
      const now = new Set<ProjectId>(projects.list().map((project) => project.id));
      for (const id of known) {
        if (!now.has(id)) store.actions.dropProject(id);
      }
      known = now;
    });
  });

  // Guard closing dirty editor tabs with an in-app AlertDialog (never `window.confirm`).
  panel.registerBeforeClose(EDITOR_TAB_KIND, (tab) => {
    if (!(tab.key in store.getSnapshot().dirtyKeys)) return true;
    const projectId = typeof tab.params.projectId === "string" ? (tab.params.projectId as ProjectId) : null;
    const relPath = typeof tab.params.relPath === "string" ? tab.params.relPath : tab.key;
    if (projectId === null) return true;
    return new Promise<boolean>((resolve) => {
      const prev = dirtyCloseResolvers.get(tab.key);
      if (prev !== undefined) prev(false);
      dirtyCloseResolvers.set(tab.key, resolve);
      store.actions.setPendingClose({ tabKey: tab.key, projectId, relPath });
    });
  });

  // Command: Ctrl+P opens & focuses project file quick search.
  ctx.commands.register({
    id: "files.quickOpen",
    title: "files.command.quickOpen",
    keys: ["Ctrl+P"],
    enabled: () => panel.scopeSource.getSnapshot().projectId !== null,
    watch: [panel.scopeSource],
    run: () => {
      const projectId = panel.scopeSource.getSnapshot().projectId;
      if (projectId !== null) openTree(projectId, true);
    },
  });

  const treeDeps: FileTreeTabDeps = {
    store,
    connectionSource: host.connection,
    t: i18n.t,
    listDir: (projectId, relPath, showHidden) => host.request("workspace/list", { projectId, relPath, showHidden }),
    findFiles: (projectId, query) => host.request("workspace/findFiles", { projectId, query, limit: 80 }),
    watchDirs: async (projectId, relPaths) => {
      try {
        await host.request("workspace/watch", { projectId, relPaths });
      } catch (error) {
        logger.warn("workspace/watch failed", { projectId, relPaths, error });
      }
    },
    unwatchDirs: async (projectId, relPaths) => {
      try {
        await host.request("workspace/unwatch", { projectId, relPaths });
      } catch {
        // Ignored on disconnect or project removal.
      }
    },
    openFile: (projectId, relPath) => openFile(projectId, relPath),
    quotePath: (relPath) => {
      const token = relPath.includes(" ") ? `@"${relPath}" ` : `@${relPath} `;
      composer.insertText(token);
      composer.focus();
    },
    openInIde: (absPath) => panel.openInPreferredIde(absPath),
    revealInExplorer: (absPath) => {
      native.shell.showItemInFolder(absPath).catch((error: unknown) => {
        logger.warn("reveal in explorer failed", { absPath, error });
      });
    },
    copyPath: (relPath) => {
      void navigator.clipboard
        .writeText(relPath)
        .then(() => {
          toast(i18n.t("files.tree.copiedPath", { path: relPath }));
        })
        .catch(() => {});
    },
  };

  const editorDeps: CodeEditorTabDeps = {
    store,
    connectionSource: host.connection,
    t: i18n.t,
    readFile: (projectId, relPath) => host.request("workspace/readFile", { projectId, relPath }),
    writeFile: (projectId, relPath, content, baseHash, force) =>
      host.request("workspace/writeFile", {
        projectId,
        relPath,
        content,
        ...(baseHash !== undefined ? { baseHash } : {}),
        ...(force === true ? { force: true } : {}),
      }),
    quoteSelection: (input) => {
      const quote = buildCodeSelectionQuote({
        id: `code-quote:${crypto.randomUUID()}`,
        ...input,
      });
      composer.addQuote(quote);
      toast(i18n.t("files.editor.quoted"));
    },
    openInIde: (absPath, line, col) => panel.openInPreferredIde(absPath, line, col),
    resolveDirtyClose,
    notifySaved: (relPath) => toast(i18n.t("files.editor.saved", { path: relPath })),
    notifySaveError: (reason) => toast.error(i18n.t("files.editor.saveFailed", { reason })),
  };

  panel.registerKind({
    kind: TREE_TAB_KIND,
    icon: "FolderTree",
    title: () => i18n.t("files.tree.tabTitle"),
    component: FileTreeTab,
    deps: treeDeps,
    launcher: {
      id: "files-tree",
      order: 20,
      label: () => i18n.t("files.tree.launcher"),
      defaultKey: TREE_TAB_KEY,
      defaultParams: () => ({}),
      enabled: (scope) => scope.projectId !== null,
    },
  });

  panel.registerKind({
    kind: EDITOR_TAB_KIND,
    icon: "FileCode2",
    title: (params) => {
      const rel = typeof params.relPath === "string" ? params.relPath : "";
      return basenameOf(rel) || i18n.t("files.tree.tabTitle");
    },
    component: CodeEditorTab,
    deps: editorDeps,
  });
}
