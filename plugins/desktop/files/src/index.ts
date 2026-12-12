// Desktop plugin `files`: project file tree, CodeMirror 6 light editor, and `ctx.files` service.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId, SessionId } from "@sokami/contracts";
// Type only: brings in `ctx.composer`, `ctx.native`, `ctx.panel`, `ctx.projects`, and `workspace/*` RPCs.
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-native";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-projects";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-shell";
import type {} from "@sokami/host-workspace/protocol";
import { RPC_CODE, RpcError, rpcErrorText } from "@sokami/rpc";
import { watchRemoved } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { createElement } from "react";
import { z } from "zod";
import { type BackupRecord, DocumentBackups } from "./backups.ts";
import type {} from "./commands.ts";
import { CodeEditorTab, type CodeEditorTabDeps } from "./components/code-editor-tab.tsx";
import { FileTreeTab, type FileTreeTabDeps } from "./components/file-tree-tab.tsx";
import { RecoverEditor, type RecoveryAction } from "./components/recover-editor.tsx";
import { createDirectoryWatches } from "./directory-watches.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { saveErrorKey } from "./save-error.ts";
import { FilesService } from "./service.ts";
import { createFilesStore } from "./store.ts";
import {
  buildCodeSelectionQuote,
  editorTabKey,
  editorWorktree,
  type FilesService as FilesServiceContract,
  type OpenWorkspaceFileOptions,
  workspaceScopeKey,
} from "./types.ts";
import { type DocumentWrite, WorkingCopies } from "./working-copies.ts";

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
export const inject = ["host", "slots", "panel", "composer", "projects", "native", "commands", "i18n"];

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
  i18n.register("en-US", enUS);

  const store = createFilesStore();
  const backupFailure = (error: unknown) => {
    logger.warn("local editor backup failed", { error });
    toast.error(i18n.t("files.recovery.failed"), { id: "files.backup.failed" });
  };
  const reportClaims = (owner: string, paths: string[], recovery: boolean) => {
    if (host.connection.getSnapshot().state !== "connected") return;
    void host.request("workspace/setDocumentClaims", { owner, paths, recovery }).catch((error) => {
      logger.warn("failed to register document claims", { error });
      toast.error(i18n.t("files.editor.claimsFailed"), { id: "files.claims.failed" });
    });
  };
  const backups = new DocumentBackups(backupFailure, (owner, paths) => reportClaims(owner, paths, true));
  ctx.effect(() => {
    const flush = () => {
      if (document.visibilityState === "hidden") void backups.flush().catch(backupFailure);
    };
    document.addEventListener("visibilitychange", flush);
    return () => {
      document.removeEventListener("visibilitychange", flush);
      backups.dispose();
    };
  });
  const notifySaveError = (error: unknown, saveAs = false) => {
    toast.error(i18n.t(saveAs ? "files.editor.copyFailed" : saveErrorKey(error)), {
      description: createElement(Details, { text: rpcErrorText(error, { includeIssues: true }) }),
      duration: 10000,
    });
  };
  const writeFile = async ({ worktreeId, ...request }: DocumentWrite) => {
    if (worktreeId) {
      // Use the visible binding only when it still resolves to the very same tree.
      // The Host also checks the original absolute path and disk version under its write lock.
      const active = panel.scopeSource.getSnapshot();
      if (active.sessionId && editorWorktree(request.projectId, active.scopeId) === worktreeId) {
        request.sessionId = active.sessionId;
      }
      if (
        !request.sessionId ||
        editorWorktree(request.projectId, panel.scopeIdFor(request.projectId, request.sessionId)) !== worktreeId
      ) {
        throw new RpcError(RPC_CODE.application, "The session no longer belongs to this worktree", {
          code: "workspace.target_changed",
        });
      }
    }
    return host.request("workspace/writeFile", request);
  };
  const reportDirty = (dirty: boolean) =>
    native.window.updateDirtyDocuments(dirty).catch((error) => {
      logger.warn("failed to notify main about unsaved documents", { error });
      toast.error(i18n.t("files.editor.closeUnavailable"));
    });
  let wasDirty = false;
  const copies: WorkingCopies = new WorkingCopies((copy) => {
    backups.changed(copy);
    const dirty = copy.dirty;
    if (wasDirty !== copies.dirty) {
      wasDirty = copies.dirty;
      if (wasDirty) void reportDirty(true);
      else
        void backups
          .flush()
          .catch(backupFailure)
          .then(() => {
            if (!copies.dirty) return reportDirty(false);
          });
    }
    if (dirty === copy.key in store.getSnapshot().dirtyKeys) return;
    reportClaims(
      backups.owner,
      copies.pending().map((item) => item.path),
      false,
    );
    store.actions.setDirty(copy.key, dirty);
    panel.updateTab(
      EDITOR_TAB_KIND,
      copy.key,
      { dirty },
      copy.target.worktreeId && copy.target.projectId
        ? `${copy.target.projectId}:${copy.target.worktreeId}`
        : panel.scopeIdFor(copy.target.projectId, copy.target.sessionId),
    );
  });
  host.onConnected(() => {
    reportClaims(
      backups.owner,
      copies.pending().map((item) => item.path),
      false,
    );
    backups.reportClaims();
  });
  ctx.effect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (copies.dirty) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    const stop = native.window.onDocumentClose((request) => {
      void copies
        .close(request, writeFile)
        .catch((error) => {
          notifySaveError(error);
          return { id: request.id, ok: false, paths: [] };
        })
        .then(async (reply) => {
          if (request.action !== "inspect") await backups.flush().catch(backupFailure);
          return native.window.replyDocumentClose(reply);
        })
        .catch((error) => logger.warn("document close reply failed", { error }));
    });
    void reportDirty(copies.dirty);
    return () => {
      stop();
      window.removeEventListener("beforeunload", beforeUnload);
    };
  });
  const dirtyCloseResolvers = new Map<string, (allow: boolean) => void>();
  const directoryWatches = createDirectoryWatches(
    async (projectId, sessionId, paths, previous) => {
      const target = { projectId, ...(sessionId !== undefined ? { sessionId } : {}) };
      if (!paths.length) {
        if (previous.length) await host.request("workspace/unwatch", { ...target, relPaths: previous });
        return [];
      }
      const result = await host.request("workspace/watch", { ...target, relPaths: paths });
      return result.watched;
    },
    (error) => logger.warn("workspace/watch failed", { error }),
  );
  ctx.effect(() =>
    host.connection.subscribe(() => {
      if (host.connection.getSnapshot().state !== "connected") directoryWatches.disconnect();
    }),
  );
  host.onNotification("workspace/watchFailed", ({ projectId, sessionId, relPath }) =>
    directoryWatches.failed(projectId, sessionId, relPath),
  );

  const resolveDirtyClose = (tabKey: string, allow: boolean): void => {
    store.actions.removePendingClose(tabKey);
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

  const openWorkspaceFile = (
    projectId: ProjectId | null,
    relPath: string,
    options?: OpenWorkspaceFileOptions & { readonly sessionId?: SessionId },
  ): void => {
    const normalizedRel = relPath.replaceAll("\\", "/").replace(/^\/+/, "");
    const sessionId = options?.sessionId;
    const scopeId = panel.scopeIdFor(projectId, sessionId);
    const key = editorTabKey(projectId, normalizedRel, sessionId, editorWorktree(projectId, scopeId));
    const title = basenameOf(normalizedRel) || normalizedRel;
    panel.open({
      kind: EDITOR_TAB_KIND,
      key,
      title,
      params: {
        ...(projectId !== null ? { projectId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        relPath: normalizedRel,
      },
      scopeId,
      reveal: options?.reveal ?? true,
    });
    if (options?.line !== undefined) {
      store.actions.requestJump(key, options.line, options.col ?? 1);
    }
  };

  const openFile = (projectId: ProjectId | null, relPath: string, options?: OpenWorkspaceFileOptions): void => {
    if (projectId === null && options?.sessionId === undefined) return;
    if (options?.sessionId !== undefined) {
      openWorkspaceFile(projectId, relPath, options);
      return;
    }
    const activeScope = panel.scopeSource.getSnapshot();
    const useWorktreeSession =
      projectId !== null &&
      activeScope.projectId === projectId &&
      activeScope.sessionId !== null &&
      activeScope.workspacePath !== null &&
      activeScope.workspacePath !== activeScope.projectPath;
    openWorkspaceFile(projectId, relPath, {
      ...options,
      ...(useWorktreeSession && activeScope.sessionId !== null ? { sessionId: activeScope.sessionId } : {}),
    });
  };

  let focusWorkspace: ((row: BackupRecord) => void) | undefined;
  let recoverBinding: ((row: BackupRecord) => SessionId | undefined) | undefined;
  const resolveBackup = async (row: BackupRecord, action: RecoveryAction) => {
    if (action === "restore") {
      const { projectId, relPath } = row;
      let sessionId = row.sessionId;
      if (row.worktreeId && editorWorktree(projectId, panel.scopeIdFor(projectId, sessionId)) !== row.worktreeId) {
        sessionId = recoverBinding?.(row);
        if (!sessionId) throw new Error(i18n.t("files.recovery.unavailable"));
      }
      const worktreeId = editorWorktree(projectId, panel.scopeIdFor(projectId, sessionId));
      const key = editorTabKey(projectId, relPath, sessionId, worktreeId);
      const target = { projectId, relPath, ...(sessionId === undefined ? {} : { sessionId }) };
      const disk = await host.request("workspace/readFile", target);
      if (disk.kind !== "text" || disk.path !== row.path || copies.get(key))
        throw new Error(i18n.t("files.recovery.unavailable"));
      const copy = copies.open(
        key,
        { ...target, ...(worktreeId && { worktreeId }) },
        {
          ...disk,
          text: row.saved,
          hash: row.hash,
          bom: row.bom,
          lineEnding: row.lineEnding,
        },
      );
      focusWorkspace?.({ ...row, ...target });
      openWorkspaceFile(projectId, relPath, sessionId ? { sessionId } : undefined);
      copy.restore(row.content, row.mtimeMs);
      await backups.flush();
    } else if (action === "export") {
      const content =
        (row.bom ? "\ufeff" : "") + (row.lineEnding === "crlf" ? row.content.replaceAll("\n", "\r\n") : row.content);
      const file = await native.dialog.saveTextFile({
        title: i18n.t("files.editor.saveAs"),
        defaultPath: basenameOf(row.relPath),
        content,
        createOnly: true,
      });
      if (file === null) return;
      toast(i18n.t("files.editor.saved", { path: file }));
    }
    await backups.complete(action !== "later");
  };
  ctx.slots.register(
    {
      name: "shell.overlay",
      id: "files.recover",
      order: 10,
      inject: () => ({ sources: { backup: backups.recovery }, onResolve: resolveBackup }),
    },
    RecoverEditor,
  );

  const openTree = (projectId?: ProjectId, focusSearch = false): void => {
    const active = panel.scopeSource.getSnapshot();
    const scopeId =
      projectId === undefined || projectId === active.projectId ? active.scopeId : panel.scopeIdFor(projectId);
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
    setProjectDiagnostics: (projectId, items) => store.actions.setProjectDiagnostics(projectId, items),
    clearProjectDiagnostics: (projectId) => store.actions.clearProjectDiagnostics(projectId),
  });

  // Forward Host `workspace/changed` notifications into the store so trees and open editors stay fresh.
  host.onNotification("workspace/changed", ({ projectId, sessionId, dirs, paths }) => {
    store.actions.bumpWorkspaceChanged(workspaceScopeKey(projectId, sessionId), paths, dirs);
  });

  const dropDirtyCloseByPrefix = (
    prefix: string,
    matchesItem: (item: { projectId: ProjectId | null; sessionId?: SessionId | null }) => boolean,
  ): void => {
    for (const item of store.getSnapshot().pendingCloseQueue) {
      if (matchesItem(item) || item.tabKey.startsWith(prefix)) resolveDirtyClose(item.tabKey, true);
    }
    for (const key of [...dirtyCloseResolvers.keys()]) {
      if (key.startsWith(prefix)) resolveDirtyClose(key, true);
    }
  };

  // Drop project cache and resolve any dangling dirty-close prompts when a project is removed.
  ctx.effect(() =>
    watchRemoved(
      projects.listSource,
      () => projects.list().map((project) => project.id),
      (id) => {
        dropDirtyCloseByPrefix(`${id}\0`, (item) => item.projectId === id);
        store.actions.dropProject(id);
      },
    ),
  );

  // Drop isolated session cache (worktrees & standalone sessions) and dirty-close prompts when a session is deleted.
  ctx.plugin({
    name: "files-sessions",
    inject: ["sessions"],
    apply(inner: Context) {
      inner.effect(() => {
        recoverBinding = ({ projectId, worktreeId }) =>
          inner.sessions
            .list()
            .find(
              (session) =>
                session.projectId === projectId &&
                session.worktree?.id === worktreeId &&
                session.worktree?.inherited !== true,
            )?.id;
        focusWorkspace = ({ projectId, sessionId }) => {
          if (sessionId) inner.sessions.open(sessionId);
          else if (panel.scopeSource.getSnapshot().projectId !== projectId) inner.sessions.openNew(projectId);
        };
        return () => {
          focusWorkspace = undefined;
          recoverBinding = undefined;
        };
      });
      inner.effect(() =>
        watchRemoved(
          inner.sessions.listSource,
          () => inner.sessions.list().map((session) => session.id),
          (id) => {
            dropDirtyCloseByPrefix(`ses:${id}\0`, (item) => item.sessionId === id);
            store.actions.dropSession(id);
          },
        ),
      );
    },
  });

  // Guard closing dirty editor tabs with a queued in-app AlertDialog (never `window.confirm`).
  panel.registerBeforeClose(EDITOR_TAB_KIND, (tab, scopeId) => {
    if (!(tab.key in store.getSnapshot().dirtyKeys)) return true;
    const projectId = typeof tab.params.projectId === "string" ? (tab.params.projectId as ProjectId) : null;
    const sessionId = typeof tab.params.sessionId === "string" ? (tab.params.sessionId as SessionId) : undefined;
    const relPath = typeof tab.params.relPath === "string" ? tab.params.relPath : tab.key;
    if (projectId === null && sessionId === undefined) return true;
    // Focus the tab so its confirmation dialog is always mounted & visible when closing background dirty tabs.
    panel.activate(EDITOR_TAB_KIND, tab.key, scopeId);
    return new Promise<boolean>((resolve) => {
      const prev = dirtyCloseResolvers.get(tab.key);
      if (prev !== undefined) prev(false);
      dirtyCloseResolvers.set(tab.key, resolve);
      store.actions.enqueuePendingClose({
        tabKey: tab.key,
        projectId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        relPath,
      });
    });
  });

  // Command: Ctrl+P opens & focuses workspace file quick search.
  ctx.commands.register({
    id: "files.quickOpen",
    title: "files.command.quickOpen",
    keys: ["Ctrl+P"],
    enabled: () => {
      const s = panel.scopeSource.getSnapshot();
      return s.projectId !== null || s.sessionId !== null;
    },
    watch: [panel.scopeSource],
    run: () => {
      const s = panel.scopeSource.getSnapshot();
      if (s.projectId !== null) openTree(s.projectId, true);
      else if (s.sessionId !== null) openTree(undefined, true);
    },
  });

  const treeDeps: FileTreeTabDeps = {
    store,
    connectionSource: host.connection,
    t: i18n.t,
    listDir: (projectId, relPath, showHidden, sessionId, cursor) =>
      host.request("workspace/list", {
        projectId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        relPath,
        showHidden,
        ...(cursor ? { cursor } : {}),
      }),
    findFiles: (projectId, query, sessionId, options, signal) =>
      host.request(
        "workspace/findFiles",
        {
          projectId,
          ...(sessionId !== undefined ? { sessionId } : {}),
          query,
          limit: 80,
          ...options,
        },
        { signal },
      ),
    watchDirs: (projectId, paths, sessionId, report) =>
      directoryWatches.subscribe(projectId, sessionId, { paths, report, editor: false }),
    openFile: (projectId, relPath, sessionId) =>
      openWorkspaceFile(projectId, relPath, sessionId !== undefined ? { sessionId } : undefined),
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
    readFile: (projectId, relPath, sessionId) =>
      host.request("workspace/readFile", {
        projectId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        relPath,
      }),
    copies,
    writeFile,
    saveAs: async (copy) => {
      const path = await native.dialog.saveTextFile({
        title: i18n.t("files.editor.saveAs"),
        defaultPath: basenameOf(copy.target.relPath),
        content: copy.exportText(),
        createOnly: true,
      });
      if (path !== null) toast(i18n.t("files.editor.saved", { path }));
    },
    watchDir: (projectId, relDir, sessionId, report) =>
      directoryWatches.subscribe(projectId, sessionId, { paths: [relDir], report, editor: true }),
    quoteSelection: (input) => {
      const quote = buildCodeSelectionQuote({
        t: i18n.t,
        id: `code-quote:${crypto.randomUUID()}`,
        ...input,
      });
      composer.addQuote(quote);
      toast(i18n.t("files.editor.quoted"));
    },
    openInIde: (absPath, line, col) => panel.openInPreferredIde(absPath, line, col),
    resolveDirtyClose,
    notifyReadError: (reason) => toast.error(i18n.t("files.editor.loadFailed"), { description: reason }),
    notifySaved: (relPath) => toast(i18n.t("files.editor.saved", { path: relPath })),
    notifySaveError,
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
      enabled: (scope) => scope.projectId !== null || scope.sessionId !== null,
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
