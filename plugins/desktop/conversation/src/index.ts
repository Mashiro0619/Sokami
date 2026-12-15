import { createStopActions } from "./stop-actions.ts";
// Desktop plugin `conversation`: the main area — the new-session view, the title bar and the transcript of a session.

import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@sokami/contracts";
// Type only: brings in `artifacts`, `browser`, `composer`, `models`, `panel`, `resource/*`, and `subagents/*`.
import type {} from "@sokami/desktop-artifacts";
import type {} from "@sokami/desktop-browser";
import type { ComposerService } from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-models";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-subagents";
import type { ModelProvider } from "@sokami/host-models/protocol";
import type {} from "@sokami/host-resources/protocol";
import type {} from "@sokami/host-subagents/protocol";
import { createStore, watchRemoved } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { createConversationActions } from "./actions.ts";
import { COPY_LAST_REPLY, REVEAL_TURN } from "./commands.ts";
import { AssistantMessage } from "./components/assistant-message.tsx";
import { ChatSettingsPage } from "./components/chat-settings-page.tsx";
import { MainArea } from "./components/main-area.tsx";
import { SessionStatsHeader } from "./components/session-stats-header.tsx";
import { SubagentsPanelTab, type SubagentsPanelTabDeps } from "./components/subagents-panel-tab.tsx";
import { UserMessage } from "./components/user-message.tsx";
import type {
  AssistantItemInjected,
  ChatSettingsInjected,
  ComposerHeaderStatInjected,
  MainInjected,
  UserItemInjected,
} from "./entries.ts";
import { errorText, isDisconnected, type Outcome } from "./errors.ts";
import { createItemsSource } from "./items-source.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import {
  EDIT_MESSAGE_MODE_KEY,
  editMessageModeSchema,
  PERFORMANCE_USAGE_KEY,
  performanceUsageSchema,
  SHOW_TRACE_ICONS_KEY,
  showTraceIconsSchema,
  THINKING_DISPLAY_KEY,
  thinkingDisplaySchema,
} from "./settings.ts";
import { CHAT_SETTINGS_CHILDREN, MAIN_CHILDREN } from "./slots.ts";
import { cachedThumbnails } from "./thumbnails.ts";
import { createConversationViewStore } from "./view-store.ts";

export type { ConversationComposerProps, ConversationItemProps, ConversationTurnFooterProps } from "./slots.ts";

export const name = "conversation";
export const inject = ["host", "sessions", "projects", "shell", "native", "settings", "slots", "commands", "i18n"];

export const Config = z.strictObject({});

/** Creates the view store and the operations, and registers the command, the main area and the two item renderers. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const sessions = ctx.sessions;
  const projects = ctx.projects;
  const shell = ctx.shell;
  const native = ctx.native;
  const settings = ctx.settings;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  settings.define(EDIT_MESSAGE_MODE_KEY, { schema: editMessageModeSchema, default: "in_place" });
  settings.define(THINKING_DISPLAY_KEY, { schema: thinkingDisplaySchema, default: "preview" });
  settings.define(SHOW_TRACE_ICONS_KEY, { schema: showTraceIconsSchema, default: false });
  settings.define(PERFORMANCE_USAGE_KEY, { schema: performanceUsageSchema, default: "detailed" });
  const editMessageMode = settings.source(EDIT_MESSAGE_MODE_KEY);
  const thinkingDisplay = settings.source(THINKING_DISPLAY_KEY);
  const showTraceIcons = settings.source(SHOW_TRACE_ICONS_KEY);
  const performanceUsage = settings.source(PERFORMANCE_USAGE_KEY);

  const store = createConversationViewStore();
  const thumbnails = cachedThumbnails((resourceId, maxDimension, signal) =>
    host
      .request(
        "resource/readImageDataUrl",
        {
          resourceId,
          ...(maxDimension === undefined ? {} : { maxDimension }),
        },
        signal ? { signal } : undefined,
      )
      .then(
        (result) => result.dataUrl,
        () => null,
      ),
  );
  ctx.effect(() => thumbnails.clear);
  host.onNotification("session/removed", () => thumbnails.clear());
  let composerService: ComposerService | undefined;
  const canInsertSuggestion = createStore(false);
  ctx.plugin({
    name: "conversation-composer",
    inject: ["composer"],
    apply(inner: Context) {
      composerService = inner.composer;
      canInsertSuggestion.set(true);
      inner.effect(() => () => {
        composerService = undefined;
        canInsertSuggestion.set(false);
      });
    },
  });
  const actions = createConversationActions({
    beginReply: sessions.replyTiming.begin,
    followOwnTurn: (sessionId, turnId) => sessions.followOwnTurn(sessionId, turnId),
    request: (method, params) => host.request(method, params),
    store,
    current: () => sessions.currentSource.getSnapshot(),
    panes: () => sessions.panesSource.getSnapshot(),
    getItem: (sessionId, id) => sessions.getItem(sessionId, id),
    rename: (sessionId, title) => sessions.rename(sessionId, title),
    fork: (sessionId, turnId, cut) => sessions.fork(sessionId, turnId, cut),
    open: (sessionId) => void ctx.commands.run("sessions.open", { sessionId }),
    openNew: (projectId) => sessions.openNew(projectId),
    pickAndAddProject: () => projects.pickAndAdd(),
    inWorkbench: () => shell.view.getSnapshot() === "workbench",
    writeClipboard: (text) => navigator.clipboard.writeText(text),
    notify: (message) => void toast(i18n.t(message)),
    openExternal: (url) => native.shell.openExternal(url),
    logWarn: (message, fields) => logger.warn(message, fields),
  });
  const itemsSource = createItemsSource((sessionId, id) => sessions.itemSource(sessionId, id));

  // A failed retry has nothing left to say once any mounted session gets a new turn.
  ctx.effect(() => sessions.panesSource.subscribe(() => actions.turnsChanged()));
  // What the view store knows about a session goes when the session does.
  ctx.effect(() =>
    watchRemoved(
      sessions.listSource,
      () => sessions.list().map((session) => session.id),
      (id) => store.actions.dropSession(id),
    ),
  );

  ctx.commands.register({
    id: COPY_LAST_REPLY,
    title: "conversation.command.copyLastReply",
    keys: ["Ctrl+Shift+C"],
    enabled: actions.copyLastReplyEnabled,
    watch: [shell.view, sessions.currentSource],
    run: () => actions.copyLastReply(),
  });
  ctx.commands.register({
    id: REVEAL_TURN,
    title: "conversation.command.revealTurn",
    requiresArgs: true,
    allowCustomKeybinding: false,
    run: ({ sessionId, turnId, expandTraces, itemId }) =>
      store.actions.requestReveal(sessionId, turnId, expandTraces, itemId),
  });

  const newCommand = ctx.commands.state("sessions.new");
  const deleteCommand = ctx.commands.state("sessions.delete");
  const modelSettingsCommand = ctx.commands.state("models.openSettings");
  const openArtifactCommand = ctx.commands.state("artifacts.open", { kind: "html", title: "", code: "" });
  const openInBrowserCommand = ctx.commands.state("browser.openUrl", { url: "about:blank" });
  const copy = (text: string): Promise<boolean> => actions.copy(text);
  const openNew = (): void => void ctx.commands.run("sessions.new");
  const downloadArtifact = (filename: string, content: string): void => {
    const isSvg = filename.toLowerCase().endsWith(".svg");
    void native.dialog
      .saveTextFile({
        title: i18n.t("i18n.markdown.download"),
        defaultPath: filename,
        content,
        filters: [
          isSvg
            ? { name: i18n.t("i18n.markdown.svgTitle"), extensions: ["svg"] }
            : { name: i18n.t("i18n.markdown.htmlTitle"), extensions: ["html", "htm"] },
        ],
      })
      .catch((error: unknown) => {
        logger.warn("failed to save artifact", { filename, error });
        toast.error(i18n.t("i18n.markdown.renderError", { message: errorText(error) }));
      });
  };

  // Optional mirror of configured model providers so Multi-Session Overview can resolve readable model names
  // without making `@sokami/desktop-models` a hard dependency of `conversation`.
  const providersStore = createStore<readonly ModelProvider[]>([]);
  const modelSetup = createStore<"model" | "provider" | null>(null);
  ctx.plugin({
    name: "conversation-models-mirror",
    inject: ["models"],
    apply(inner: Context) {
      const models = inner.models;
      const sync = () => {
        const providers = models.providersSource.getSnapshot();
        providersStore.set(providers);
        modelSetup.set(
          models.status !== "ready" || providers.some((provider) => provider.models.length > 0)
            ? null
            : providers.length === 0
              ? "provider"
              : "model",
        );
      };
      sync();
      const offProviders = models.providersSource.subscribe(sync);
      const offStatus = models.stateSource.subscribe(sync);
      inner.effect(() => () => {
        offProviders();
        offStatus();
        modelSetup.set(null);
        providersStore.set([]);
      });
    },
  });

  const stops = createStopActions({
    storage: window.sessionStorage,
    send: (request) => host.request("execution/stop", request),
    lookup: async (operationId) => (await host.request("execution/getStopReceipt", { operationId })).receipt,
    warn: (error) => logger.warn("Could not recover stop receipt", { error }),
    report: (receipt) => {
      if (!receipt || receipt.status === "interrupted") {
        toast.warning(i18n.t("conversation.overview.stopUnconfirmed"));
        return;
      }
      const failed = receipt.results.filter((r) => r.state === "failed" || r.state === "unconfirmed");
      const stopped = receipt.results.filter((r) => r.state === "stopped").length;
      if (failed.length)
        toast.warning(i18n.t("conversation.overview.stoppedAllPartial", { stopped, failed: failed.length }), {
          description: failed.map((r) => [r.id, r.reason].join(" · ")).join("\n"),
        });
      else toast(i18n.t("conversation.overview.stopRecovered", { count: receipt.results.length }));
    },
  });
  ctx.effect(() => () => stops.dispose());
  host.onConnected(() => void stops.reconnect());
  const stop = async (request: Parameters<typeof stops.stop>[0]) => {
    const receipt = await stops.stop(request);
    if (receipt.durable === false) toast.warning(i18n.t("conversation.overview.stopNotRecorded"));
    return receipt;
  };
  const pinningSessions = new Set<SessionId>();
  const stopSessionRun = async (sessionId: SessionId): Promise<Outcome> => {
    try {
      const { results } = await stop({
        scope: "session",
        sessionId,
        includeDescendants: true,
      });
      const failed = results.filter((r) => r.state === "failed" || r.state === "unconfirmed");
      if (failed.length)
        return {
          message: "conversation.overview.stopFailed",
          details: failed.map((r) => [r.id, r.reason].join(" · ")).join("\n"),
        };
      return null;
    } catch (error) {
      if (isDisconnected(error)) return { message: "conversation.overview.stopDisconnected", details: null };
      return { message: "conversation.overview.stopFailed", details: errorText(error) };
    }
  };

  ctx.slots.register(
    {
      name: "workbench.main",
      children: MAIN_CHILDREN,
      store,
      inject: (): MainInjected => ({
        sources: {
          current: sessions.currentSource,
          panes: sessions.panesSource,
          viewMode: sessions.viewModeSource,
          listState: sessions.listStateSource,
          sessions: sessions.listSource,
          projects: projects.listSource,
          projectsState: projects.stateSource,
          providers: providersStore,
          modelSetup,
          connection: host.connection,
          items: itemsSource,
          deleteCommand,
          newCommand,
          showTraceIcons,
          thinkingDisplay,
          performanceUsage,
          canInsertSuggestion,
        },
        formatDuration: (ms) => i18n.formatDuration(ms),
        onPickProject: (projectId) => void ctx.commands.run("sessions.new", { projectId }),
        formatRelativeTime: (timestamp, now) => i18n.formatRelativeTime(timestamp, now),
        onAddProject: () => void actions.addProject(),
        onSetupModel: () => {
          const providers = providersStore.getSnapshot();
          if (providers.length === 0) void ctx.commands.run("models.addProvider");
          else
            void ctx.commands.run(
              "models.openSettings",
              providers.length === 1 && providers[0] ? { providerId: providers[0].id } : undefined,
            );
        },
        onSubmitRename: actions.submitRename,
        onDelete: (sessionId) => void ctx.commands.run("sessions.delete", { sessionId }),
        onNewSession: openNew,
        onReloadSessions: () => void sessions.reload(),
        onReadCompaction: (params) => host.request("session/readCompaction", params),
        onReadOlder: (sessionId) => sessions.readOlder(sessionId),
        onReadWindow: (sessionId, target) => sessions.readWindow(sessionId, target),
        onReadItem: (sessionId, turnId, itemId) => sessions.readItem(sessionId, turnId, itemId),
        onResubscribe: (sessionId) => sessions.resubscribe(sessionId),
        onRetry: (sessionId, turnId) => void actions.retry(sessionId, turnId),
        onFork: (sessionId, turnId) => void actions.fork(sessionId, turnId, "after"),
        onOpenExternal: (url) => void actions.openLink(url),
        onOpenSession: (sessionId) => void ctx.commands.run("sessions.open", { sessionId }),
        onOpenInSplit: (sessionId) => void ctx.commands.run("sessions.openInSplit", { sessionId }),
        onCloseSplit: () => {
          sessions.closeSplit();
          void ctx.commands.run("composer.focus");
        },
        onFocusPane: (pane) => sessions.focusPane(pane),
        onExitOverview: () => sessions.setViewMode("chat"),
        onMarkRead: (sessionId) => sessions.markRead(sessionId),
        onMarkAllRead: () => sessions.markAllRead(),
        onTogglePin: async (sessionId, pinned) => {
          if (pinningSessions.has(sessionId)) return;
          pinningSessions.add(sessionId);
          try {
            await sessions.updateMeta(sessionId, { pinned });
          } catch (error) {
            if (isDisconnected(error)) return;
            toast.error(i18n.t("conversation.overview.pinFailed", { message: errorText(error) }));
          } finally {
            pinningSessions.delete(sessionId);
          }
        },
        onEditTags: (sessionId) => void ctx.commands.run("sessions.editTags", { sessionId }),
        onExportMarkdown: (sessionId) => void ctx.commands.run("sessions.exportMarkdown", { sessionId }),
        onToggleArchive: (sessionId, archived) =>
          void ctx.commands.run("sessions.toggleArchive", { sessionId, archived }),
        onStopTurn: stopSessionRun,
        onStopAllTurns: () => stop({ scope: "all" }),
        onCopy: copy,
        onInsertSuggestion: (projectId, text) => {
          if (composerService === undefined) return;
          composerService.insertText(text, { kind: "new", projectId });
          composerService.focus();
        },
      }),
    },
    MainArea,
  );
  ctx.slots.register(
    {
      name: "conversation.item",
      key: "userMessage",
      store,
      inject: (): UserItemInjected => ({
        sources: { connection: host.connection, sessions: sessions.listSource, editMessageMode },
        formatRelativeTime: (timestamp) => i18n.formatRelativeTime(timestamp),
        onCopy: copy,
        onEdit: (sessionId, turnId, itemId, text, attachments) =>
          actions.edit(sessionId, turnId, itemId, text, attachments),
        onRewrite: (sessionId, turnId) => void actions.fork(sessionId, turnId, "before"),
        onReadImageDataUrl: thumbnails.load,
        onReadResourceText: (resourceId, offsetBytes, maxBytes) =>
          host.request("resource/readText", { resourceId, offsetBytes, maxBytes }).catch(() => null),
      }),
    },
    UserMessage,
  );
  ctx.slots.register(
    {
      name: "conversation.item",
      key: "assistantMessage",
      store,
      inject: (): AssistantItemInjected => ({
        observeReply: sessions.replyTiming.observe,
        sources: {
          connection: host.connection,
          modelSettingsCommand,
          newCommand,
          openArtifactCommand,
          openInBrowserCommand,
          thinkingDisplay,
        },
        formatDuration: (ms) => i18n.formatDuration(ms),
        onCopy: copy,
        onOpenExternal: (url) => void actions.openLink(url),
        onOpenInBrowser: (url) => void ctx.commands.run("browser.openUrl", { url }),
        onOpenArtifact: (artifact) => void ctx.commands.run("artifacts.open", artifact),
        onDownloadArtifact: (filename, content) => downloadArtifact(filename, content),
        onOpenModelSettings: (providerId) => void ctx.commands.run("models.openSettings", { providerId }),
        onCompactSession: async (sessionId) => {
          try {
            await host.request("session/compact", { sessionId });
            toast.success(i18n.t("conversation.error.compactDone"));
          } catch (error) {
            if (isDisconnected(error)) return;
            toast.error(i18n.t("conversation.error.compactFailed", { message: errorText(error) }));
          }
        },
        onNewSession: openNew,
      }),
    },
    AssistantMessage,
  );
  ctx.slots.register(
    {
      name: "settings.page",
      key: "chat",
      order: 15,
      children: CHAT_SETTINGS_CHILDREN,
      meta: {
        title: "conversation.settings.title",
        icon: "MessageSquare",
        keywords: "conversation.settings.keywords",
      },
      inject: (): ChatSettingsInjected => ({
        sources: { connection: host.connection, editMessageMode, thinkingDisplay, showTraceIcons, performanceUsage },
        onSelectEditMessageMode: (mode) => settings.set(EDIT_MESSAGE_MODE_KEY, mode),
        onSelectThinkingDisplay: (mode) => settings.set(THINKING_DISPLAY_KEY, mode),
        onToggleTraceIcons: (show) => settings.set(SHOW_TRACE_ICONS_KEY, show),
        onSelectPerformanceUsage: (mode) => settings.set(PERFORMANCE_USAGE_KEY, mode),
      }),
    },
    ChatSettingsPage,
  );
  ctx.slots.register(
    {
      name: "composer.header",
      id: "session-stats",
      order: 10,
      inject: (): ComposerHeaderStatInjected => ({
        sources: { panes: sessions.panesSource, performanceUsage },
      }),
    },
    SessionStatsHeader,
  );

  // Obtain a renderer authorized for `conversation`'s own child slots so the right Workbench panel's
  // `子智能体` tab renders full interactive subagent transcripts, turn footers, and composers.
  const renderEmbeddedSlot = ctx.slots.createRenderer({
    "conversation.item": "keyed",
    "conversation.turn.footer": "list",
    "conversation.composer": "single",
  });

  // Optional right Workbench panel integration: when `panel` and `models` are loaded, register the single
  // Codex-style `子智能体` tab and route opening any child subagent into it instead of opening a third column.
  ctx.plugin({
    name: "conversation-subagents-panel",
    inject: ["panel", "models", "host", "sessions", "subagents"],
    apply(inner: Context) {
      const panel = inner.panel;
      const models = inner.models;
      const innerHost = inner.host;
      const innerSessions = inner.sessions;
      const innerSubagents = inner.subagents;

      const tabDeps: SubagentsPanelTabDeps = {
        panesSource: innerSessions.panesSource,
        sessionsSource: innerSessions.listSource,
        subagentsSource: innerSubagents.listSource,
        providersSource: models.providersSource,
        connectionSource: innerHost.connection,
        asideOpenSource: shell.asideOpen,
        showTraceIconsSource: showTraceIcons,
        thinkingDisplaySource: thinkingDisplay,
        performanceUsageSource: performanceUsage,
        store,
        itemsSource,
        renderSlot: renderEmbeddedSlot,
        t: i18n.t,
        formatDuration: (ms) => i18n.formatDuration(ms),
        formatRelativeTime: (timestamp) => i18n.formatRelativeTime(timestamp),
        onSetAsideSession: (sessionId) => innerSessions.setAsideSession(sessionId),
        onRetryDelivery: async (sessionId) => {
          const { count } = await innerHost.request("subagents/retryDelivery", { sessionId });
          await innerSubagents.reload();
          return count;
        },
        onStopAll: async (parentSessionId) => {
          const res = await innerHost.request("subagents/stopAll", { parentSessionId });
          await innerSubagents.reload();
          return res;
        },
        onReadCompaction: (params) => host.request("session/readCompaction", params),
        onReadOlder: (sessionId) => sessions.readOlder(sessionId),
        onReadWindow: (sessionId, target) => sessions.readWindow(sessionId, target),
        onReadItem: (sessionId, turnId, itemId) => sessions.readItem(sessionId, turnId, itemId),
        onResubscribe: (sessionId) => innerSessions.resubscribe(sessionId),
        onRetry: (sessionId, turnId) => void actions.retry(sessionId, turnId),
        onFork: (sessionId, turnId) => void actions.fork(sessionId, turnId, "after"),
        onOpenSession: (sessionId) => void ctx.commands.run("sessions.open", { sessionId }),
        onOpenExternal: (url) => void actions.openLink(url),
        onCopy: copy,
      };

      const SUBAGENTS_TAB_KIND = "subagents.panel";
      const SUBAGENTS_TAB_KEY = "active";

      panel.registerKind({
        kind: SUBAGENTS_TAB_KIND,
        icon: "Bot",
        title: () => i18n.t("conversation.subagentsPanel.tabTitle"),
        component: SubagentsPanelTab,
        deps: tabDeps,
        launcher: {
          id: "subagents",
          order: 55,
          label: () => i18n.t("conversation.subagentsPanel.tabTitle"),
          defaultKey: SUBAGENTS_TAB_KEY,
          defaultParams: () => ({}),
        },
      });

      innerSessions.registerSubagentViewer((sessionId, rootSessionId) => {
        const rootProjectId = innerSessions.get(rootSessionId)?.projectId ?? null;
        const scopeId = panel.scopeIdFor(rootProjectId, rootSessionId);
        const params = { sessionId, rootSessionId };
        panel.open({
          kind: SUBAGENTS_TAB_KIND,
          key: SUBAGENTS_TAB_KEY,
          params,
          scopeId,
          reveal: true,
        });
        panel.updateTab(SUBAGENTS_TAB_KIND, SUBAGENTS_TAB_KEY, { params }, scopeId);
      });
    },
  });
}
