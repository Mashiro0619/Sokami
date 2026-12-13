// Desktop plugin `sessions`: the client model of sessions, ctx.sessions, and the sessions of the sidebar.

import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@sokami/contracts";
// Type only: brings in optional ctx.native for Save File dialogs.
import type { NativeService } from "@sokami/desktop-native";
import { watchRemoved } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { createSessionsCommands } from "./commands.ts";
import { ArchivedSessionsPage } from "./components/archived-sessions-page.tsx";
import { ForkWorkspaceDialog } from "./components/fork-workspace-dialog.tsx";
import { NewSessionButton } from "./components/new-session-button.tsx";
import { OverviewButton } from "./components/overview-button.tsx";
import { ProjectSessions } from "./components/project-sessions.tsx";
import { SessionsSection } from "./components/sessions-section.tsx";
import type { ArchivedPageInjected, ListInjected, NewSessionInjected, OverviewButtonInjected } from "./entries.ts";
import { createForkPicker, forkWorkspaces } from "./fork-workspaces.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createSessionsModel } from "./model.ts";
import { SessionsService } from "./service.ts";
import { LAST_OPENED_KEY, lastOpenedSchema } from "./settings.ts";
import { createSessionsViewStore } from "./view-store.ts";

export type { ReplyObservation, ReplyWait } from "./reply-timing.ts";
export type {
  CurrentState,
  ForkOrigin,
  HistoryAction,
  HistoryTarget,
  ListState,
  ListStatus,
  PaneId,
  PaneState,
  PanesState,
  SessionMetaPatch,
  SessionsClient,
  SessionView,
  Target,
  TurnView,
  WorkbenchViewMode,
} from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    sessions: SessionsService;
  }
}

export const name = "sessions";
export const inject = ["host", "slots", "i18n", "commands", "settings", "shell", "projects"];

export const Config = z.strictObject({});

/** Creates the model and the view store, provides the service, and registers the commands and the sidebar entries. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const settings = ctx.settings;
  const shell = ctx.shell;
  const projects = ctx.projects;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);
  settings.define(LAST_OPENED_KEY, { schema: lastOpenedSchema, default: null });

  let native: NativeService | undefined;
  ctx.plugin({
    name: "sessions",
    inject: ["native"],
    apply(inner: Context) {
      native = inner.native;
      inner.effect(() => () => {
        native = undefined;
      });
    },
  });

  const connected = (): boolean => host.connection.getSnapshot().state === "connected";
  const model = createSessionsModel({
    prepareRemoval: (id) => native?.window.prepareDocumentRemoval({ sessionId: id }) ?? Promise.resolve(true),
    request: (method, params, options) => host.request(method, params, options),
    projects: {
      status: () => projects.status,
      registered: (id) => projects.get(id) !== undefined,
    },
    settings: {
      status: () => settings.status.getSnapshot(),
      lastOpened: () => settings.get(LAST_OPENED_KEY),
      saveLastOpened: (value) => settings.set(LAST_OPENED_KEY, value),
    },
    isInWorkbench: () => shell.view.getSnapshot() === "workbench",
    canTimeReplies: () => connected() && document.visibilityState === "visible",
    frame: (flush) => void requestAnimationFrame(flush),
    logWarn: (message, fields) => logger.warn(message, fields),
  });
  ctx.effect(() => {
    const { prune, clear } = model.replyTiming;
    const off = [host.connection, shell.view, model.viewModeSource, model.panesSource].map((source) =>
      source.subscribe(prune),
    );
    document.addEventListener("visibilitychange", prune);
    return () => {
      document.removeEventListener("visibilitychange", prune);
      for (const unsubscribe of off) unsubscribe();
      clear();
    };
  });
  const store = createSessionsViewStore();
  const picker = createForkPicker();
  new SessionsService(ctx, model, async (id) => {
    const list = model.list();
    const source = list.find((item) => item.id === id);
    if (!source?.projectId) return undefined;
    const project = projects.get(source.projectId);
    if (!project) return undefined;
    return picker.choose(forkWorkspaces(source, list, project.path));
  });
  ctx.slots.register(
    {
      name: "shell.overlay",
      id: "sessions.fork-workspace",
      order: 15,
      inject: () => ({ sources: { choices: picker.choices }, onResolve: picker.settle }),
    },
    ForkWorkspaceDialog,
  );
  ctx.effect(() => {
    const off = host.connection.subscribe(() => {
      if (!connected()) picker.settle(null);
    });
    return () => {
      off();
      picker.settle(null);
    };
  });

  // Returning to the workbench chat view clears unread indicators on already-visible sessions (`[S-09]`).
  ctx.effect(() =>
    shell.view.subscribe(() => {
      if (shell.view.getSnapshot() === "workbench" && model.viewModeSource.getSnapshot() === "chat") {
        model.setViewMode("chat");
      }
    }),
  );

  // Notifications first, then the read: nothing that happens in between is missed.
  host.onNotification("session/updated", (payload) => model.applySessionUpdated(payload));
  host.onNotification("session/removed", (payload) => model.applySessionRemoved(payload));
  host.onNotification("session/workspaceRetained", ({ path }) => {
    toast.warning(i18n.t("sessions.delete.retained"), {
      description: path,
      duration: Number.POSITIVE_INFINITY,
      action: {
        label: i18n.t("sessions.delete.reveal"),
        onClick: () => {
          void native?.shell.showItemInFolder(path).catch(() => {
            toast.error(i18n.t("sessions.delete.revealFailed"), { description: path });
          });
        },
      },
    });
  });
  host.onNotification("turn/started", (payload) => model.applyTurnStarted(payload));
  host.onNotification("turn/completed", (payload) => model.applyTurnCompleted(payload));
  host.onNotification("item/started", (payload) => model.applyItemStarted(payload));
  host.onNotification("item/delta", (payload) => model.applyItemDelta(payload));
  host.onNotification("item/completed", (payload) => model.applyItemCompleted(payload));
  host.onNotification("session/compactionUpdated", (payload) => model.applyCompactionUpdated(payload));
  host.onNotification("session/markersUpdated", (payload) => model.applyMarkersUpdated(payload));
  host.onNotification("session/statsUpdated", (payload) => model.applyStatsUpdated(payload));
  host.onNotification("session/rewound", (payload) => model.applySessionRewound(payload));
  host.onConnected(() => model.connected());

  ctx.effect(() => settings.status.subscribe(() => model.settingsChanged()));
  ctx.effect(() => {
    const offList = projects.listSource.subscribe(() => model.projectsChanged());
    const offState = projects.stateSource.subscribe(() => model.projectsChanged());
    return () => {
      offList();
      offState();
    };
  });
  ctx.effect(() =>
    watchRemoved(
      model.listSource,
      () => model.list().map((session) => session.id),
      (id) => store.actions.dropSession(id),
    ),
  );
  ctx.effect(() => () => model.dispose());

  const commands = createSessionsCommands({
    model,
    store,
    connected,
    sidebarVisible: () => shell.sidebarVisible.getSnapshot(),
    showWorkbench: () => shell.showView("workbench"),
    showProject: (projectId) => projects.showInSidebar(projectId),
    focusComposer: () => void ctx.commands.run("composer.focus"),
  });
  ctx.commands.register({
    id: "sessions.new",
    title: "sessions.command.new",
    keys: ["Ctrl+N"],
    run: commands.openNew,
  });
  ctx.commands.register({
    id: "sessions.open",
    title: "sessions.command.open",
    enabled: commands.openEnabled,
    watch: [model.listSource],
    requiresArgs: true,
    allowCustomKeybinding: false,
    run: commands.open,
  });
  ctx.commands.register({
    id: "sessions.openInSplit",
    title: "sessions.command.openInSplit",
    enabled: commands.openEnabled,
    watch: [model.listSource],
    requiresArgs: true,
    allowCustomKeybinding: false,
    run: ({ sessionId }) => {
      shell.showView("workbench");
      model.openInSplit(sessionId);
    },
  });
  ctx.commands.register({
    id: "sessions.closeSplit",
    title: "sessions.command.closeSplit",
    enabled: () => model.panesSource.getSnapshot().secondary !== null,
    watch: [model.panesSource],
    run: () => model.closeSplit(),
  });
  const exportSessionMarkdown = async (sessionId: SessionId): Promise<void> => {
    try {
      const { markdown, suggestedFilename } = await model.exportMarkdown(sessionId, true);
      if (native !== undefined) {
        const savedPath = await native.dialog.saveTextFile({
          title: i18n.t("sessions.export.dialogTitle"),
          defaultPath: suggestedFilename,
          content: markdown,
          filters: [{ name: "Markdown", extensions: ["md"] }],
        });
        if (savedPath !== null) {
          toast(i18n.t("sessions.export.done", { path: savedPath }));
        }
      } else if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
        await navigator.clipboard.writeText(markdown);
        toast(i18n.t("sessions.export.done", { path: suggestedFilename }));
      }
    } catch (error) {
      toast.error(
        i18n.t("sessions.export.failed", { message: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const toggleSessionArchive = (sessionId: SessionId, archived: boolean): void => {
    void model
      .updateMeta(sessionId, { archived })
      .then(() => {
        if (!archived) {
          toast(i18n.t("sessions.archive.restoredToast"));
          return;
        }
        const panes = model.panesSource.getSnapshot();
        const target = model.get(sessionId);
        if (panes.aside?.target?.kind === "session" && panes.aside.target.sessionId === sessionId) {
          model.setAsideSession(null);
        }
        if (panes.secondary?.target?.kind === "session" && panes.secondary.target.sessionId === sessionId) {
          model.closeSplit();
        }
        if (panes.primary.target?.kind === "session" && panes.primary.target.sessionId === sessionId) {
          model.replacePrimaryWithNew(target?.projectId ?? null);
        }
        toast(i18n.t("sessions.archive.archivedToast"), {
          action: {
            label: i18n.t("sessions.archive.undo"),
            onClick: () => {
              void model
                .updateMeta(sessionId, { archived: false })
                .then(() => {
                  model.open(sessionId);
                })
                .catch((error) => {
                  toast.error(
                    i18n.t("sessions.meta.failed", {
                      message: error instanceof Error ? error.message : String(error),
                    }),
                  );
                });
            },
          },
        });
      })
      .catch((error) => {
        toast.error(
          i18n.t("sessions.meta.failed", { message: error instanceof Error ? error.message : String(error) }),
        );
      });
  };

  ctx.commands.register({
    id: "sessions.toggleOverview",
    title: "sessions.command.toggleOverview",
    keys: ["Ctrl+Shift+O"],
    run: () => {
      const fromOtherView = shell.view.getSnapshot() !== "workbench";
      shell.showView("workbench");
      const currentMode = model.viewModeSource.getSnapshot();
      model.setViewMode(fromOtherView ? "overview" : currentMode === "overview" ? "chat" : "overview");
    },
  });
  ctx.commands.register({
    id: "sessions.editTags",
    title: "sessions.command.editTags",
    enabled: (args) => connected() && args !== undefined && model.get(args.sessionId) !== undefined,
    watch: [host.connection, model.listSource],
    requiresArgs: true,
    allowCustomKeybinding: false,
    run: ({ sessionId }) => store.actions.openEditTags(sessionId),
  });
  ctx.commands.register({
    id: "sessions.exportMarkdown",
    title: "sessions.command.exportMarkdown",
    enabled: (args) => connected() && args !== undefined && model.get(args.sessionId) !== undefined,
    watch: [host.connection, model.listSource],
    requiresArgs: true,
    allowCustomKeybinding: false,
    run: ({ sessionId }) => void exportSessionMarkdown(sessionId),
  });
  ctx.commands.register({
    id: "sessions.toggleArchive",
    title: "sessions.command.toggleArchive",
    enabled: (args) => connected() && args !== undefined && model.get(args.sessionId) !== undefined,
    watch: [host.connection, model.listSource],
    requiresArgs: true,
    allowCustomKeybinding: false,
    run: ({ sessionId, archived }) => toggleSessionArchive(sessionId, archived),
  });
  ctx.commands.register({
    id: "sessions.rename",
    title: "sessions.command.rename",
    keys: ["F2"],
    enabled: commands.renameEnabled,
    watch: [host.connection, shell.sidebarVisible, store],
    run: commands.rename,
  });
  ctx.commands.register({
    id: "sessions.delete",
    title: "sessions.command.delete",
    keys: ["Delete"],
    enabled: commands.removeEnabled,
    watch: [host.connection, store],
    run: commands.remove,
  });

  const newCommand = ctx.commands.state("sessions.new");
  const overviewCommand = ctx.commands.state("sessions.toggleOverview");
  ctx.slots.register(
    {
      name: "workbench.sidebar.top",
      id: "new-session",
      order: 10,
      store,
      inject: (): NewSessionInjected => ({
        sources: { current: model.currentSource, viewMode: model.viewModeSource, command: newCommand },
        onNew: () => void ctx.commands.run("sessions.new"),
      }),
    },
    NewSessionButton,
  );
  ctx.slots.register(
    {
      name: "workbench.sidebar.top",
      id: "overview-toggle",
      order: 15,
      inject: (): OverviewButtonInjected => ({
        sources: {
          viewMode: model.viewModeSource,
          sessions: model.listSource,
          listState: model.listStateSource,
          command: overviewCommand,
        },
        onToggleOverview: () => void ctx.commands.run("sessions.toggleOverview"),
      }),
    },
    OverviewButton,
  );
  const renameCommand = ctx.commands.state("sessions.rename", undefined);
  const deleteCommand = ctx.commands.state("sessions.delete", undefined);
  const onPrepareDelete: ListInjected["onPrepareDelete"] = async (sessionId, signal) =>
    (await host.request("session/prepareDelete", { sessionId }, { signal })).workspace;
  const onConfirmDelete: ListInjected["onConfirmDelete"] = async (sessionId, decision) => {
    if (!decision) return commands.confirmRemove(sessionId);
    const { action, version } = decision;
    if (action === "discard") return commands.confirmRemove(sessionId, { action, version });
    const bridge = native;
    if (!bridge || !(await bridge.window.prepareDocumentRemoval({ sessionId, saveOnly: true }))) {
      return { message: "sessions.delete.saveFailed", details: null };
    }
    if (action === "keep") {
      store.actions.closeRemove();
      toast(i18n.t("sessions.delete.kept"));
      return null;
    }
    const targetPath = await bridge.dialog.pickFolder({ title: i18n.t("sessions.delete.exportFolder") });
    if (targetPath === null) {
      store.actions.closeRemove();
      return null;
    }
    return commands.confirmRemove(sessionId, { action, version, targetPath });
  };
  const listInjected = (): ListInjected => ({
    sources: {
      sessions: model.listSource,
      listState: model.listStateSource,
      current: model.currentSource,
      panes: model.panesSource,
      viewMode: model.viewModeSource,
      connection: host.connection,
      renameCommand,
      deleteCommand,
    },
    formatRelativeTime: (timestamp, now) => i18n.formatRelativeTime(timestamp, now),
    onOpen: (sessionId) => void ctx.commands.run("sessions.open", { sessionId }),
    onOpenInSplit: (sessionId) => void ctx.commands.run("sessions.openInSplit", { sessionId }),
    onTogglePin: (sessionId, pinned) =>
      void model.updateMeta(sessionId, { pinned }).catch((error) => {
        toast.error(
          i18n.t("sessions.meta.failed", { message: error instanceof Error ? error.message : String(error) }),
        );
      }),
    onToggleArchive: (sessionId, archived) => toggleSessionArchive(sessionId, archived),
    onEditTags: (sessionId) => store.actions.openEditTags(sessionId),
    onSaveTags: async (sessionId, tags) => {
      try {
        await model.updateMeta(sessionId, { tags });
        toast(i18n.t("sessions.tags.saved"));
      } catch (error) {
        toast.error(
          i18n.t("sessions.meta.failed", { message: error instanceof Error ? error.message : String(error) }),
        );
        throw error;
      }
    },
    onExportMarkdown: (sessionId) => void exportSessionMarkdown(sessionId),
    onRename: (sessionId) => void ctx.commands.run("sessions.rename", { sessionId }),
    onDelete: (sessionId) => void ctx.commands.run("sessions.delete", { sessionId }),
    onSubmitRename: commands.submitRename,
    onPrepareDelete,
    onConfirmDelete,
    onRetry: () => void model.reload(),
  });
  ctx.slots.register(
    { name: "workbench.sidebar.section", id: "sessions", order: 20, store, inject: listInjected },
    SessionsSection,
  );
  ctx.slots.register({ name: "projects.group.sessions", store, inject: listInjected }, ProjectSessions);
  ctx.slots.register(
    {
      name: "settings.page",
      key: "archived",
      order: 36,
      meta: {
        title: "sessions.archived.title",
        icon: "Archive",
        keywords: "sessions.archived.keywords",
      },
      inject: (): ArchivedPageInjected => ({
        sources: {
          sessions: model.listSource,
          listState: model.listStateSource,
          projects: projects.listSource,
          connection: host.connection,
        },
        onOpen: (sessionId) => {
          void ctx.commands.run("settings.close");
          void ctx.commands.run("sessions.open", { sessionId });
        },
        onUnarchive: async (sessionId) => {
          await model.updateMeta(sessionId, { archived: false });
          toast(i18n.t("sessions.archive.restoredToast"));
        },
        onPrepareDelete,
        onConfirmDelete,
        onRetry: () => void model.reload(),
      }),
    },
    ArchivedSessionsPage,
  );
}
