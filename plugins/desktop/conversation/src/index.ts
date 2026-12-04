// Desktop plugin `conversation`: the main area — the new-session view, the title bar and the transcript of a session.

import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@sokami/contracts";
// Type only: brings in `models`, `panel`, `resource/*`, and `subagents/*`.
import type {} from "@sokami/desktop-models";
import type {} from "@sokami/desktop-panel";
import type { ModelProvider } from "@sokami/host-models/protocol";
import type {} from "@sokami/host-resources/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { createConversationActions } from "./actions.ts";
import { COPY_LAST_REPLY, REVEAL_TURN } from "./commands.ts";
import { AssistantMessage } from "./components/assistant-message.tsx";
import { ChatSettingsPage } from "./components/chat-settings-page.tsx";
import { MainArea } from "./components/main-area.tsx";
import { SessionStatsHeader } from "./components/session-stats-header.tsx";
import {
  createKeyedItemsHook,
  SubagentsPanelTab,
  type SubagentsPanelTabDeps,
} from "./components/subagents-panel-tab.tsx";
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

  settings.define(EDIT_MESSAGE_MODE_KEY, { schema: editMessageModeSchema, default: "in_place" });
  settings.define(THINKING_DISPLAY_KEY, { schema: thinkingDisplaySchema, default: "preview" });
  settings.define(SHOW_TRACE_ICONS_KEY, { schema: showTraceIconsSchema, default: false });
  settings.define(PERFORMANCE_USAGE_KEY, { schema: performanceUsageSchema, default: "detailed" });
  const editMessageMode = settings.source(EDIT_MESSAGE_MODE_KEY);
  const thinkingDisplay = settings.source(THINKING_DISPLAY_KEY);
  const showTraceIcons = settings.source(SHOW_TRACE_ICONS_KEY);
  const performanceUsage = settings.source(PERFORMANCE_USAGE_KEY);

  const store = createConversationViewStore();
  const actions = createConversationActions({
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
  ctx.effect(() => {
    let known = new Set<SessionId>(sessions.list().map((session) => session.id));
    return sessions.listSource.subscribe(() => {
      const now = new Set<SessionId>(sessions.list().map((session) => session.id));
      for (const id of known) if (!now.has(id)) store.actions.dropSession(id);
      known = now;
    });
  });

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
    run: ({ sessionId, turnId, expandTraces }) => store.actions.requestReveal(sessionId, turnId, expandTraces),
  });

  const newCommand = ctx.commands.state("sessions.new");
  const deleteCommand = ctx.commands.state("sessions.delete");
  const modelSettingsCommand = ctx.commands.state("models.openSettings");
  const copy = (text: string): Promise<boolean> => actions.copy(text);
  const openNew = (): void => void ctx.commands.run("sessions.new");

  // Optional mirror of configured model providers so Multi-Session Overview can resolve readable model names
  // without making `@sokami/desktop-models` a hard dependency of `conversation`.
  const providersStore = createStore<readonly ModelProvider[]>([]);
  ctx.plugin({
    name: "conversation-models-mirror",
    inject: ["models"],
    apply(inner: Context) {
      providersStore.set(inner.models.providersSource.getSnapshot());
      const off = inner.models.providersSource.subscribe(() => {
        providersStore.set(inner.models.providersSource.getSnapshot());
      });
      inner.effect(() => () => {
        off();
        providersStore.set([]);
      });
    },
  });

  const stopSessionRun = async (sessionId: SessionId, runningViaSubagent: boolean): Promise<Outcome> => {
    const turn = sessions.get(sessionId)?.lastTurn;
    try {
      if (turn?.status === "running") {
        await host.request("turn/interrupt", { sessionId, turnId: turn.id });
      } else if (runningViaSubagent) {
        await host.request("subagents/stopAll", { parentSessionId: sessionId });
      }
      return null;
    } catch (error) {
      if (isDisconnected(error)) return "disconnected";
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
          connection: host.connection,
          items: itemsSource,
          deleteCommand,
          newCommand,
          showTraceIcons,
          thinkingDisplay,
          performanceUsage,
        },
        formatDuration: (ms) => i18n.formatDuration(ms),
        onPickProject: (projectId) => void ctx.commands.run("sessions.new", { projectId }),
        onAddProject: () => void actions.addProject(),
        onSubmitRename: actions.submitRename,
        onDelete: (sessionId) => void ctx.commands.run("sessions.delete", { sessionId }),
        onNewSession: openNew,
        onReloadSessions: () => void sessions.reload(),
        onResubscribe: (sessionId) => sessions.resubscribe(sessionId),
        onRetry: (sessionId, turnId) => void actions.retry(sessionId, turnId),
        onFork: (sessionId, turnId) => void actions.fork(sessionId, turnId, "after"),
        onOpenSession: (sessionId) => void ctx.commands.run("sessions.open", { sessionId }),
        onOpenInSplit: (sessionId) => void ctx.commands.run("sessions.openInSplit", { sessionId }),
        onCloseSplit: () => sessions.closeSplit(),
        onFocusPane: (pane) => sessions.focusPane(pane),
        onExitOverview: () => sessions.setViewMode("chat"),
        onMarkRead: (sessionId) => sessions.markRead(sessionId),
        onMarkAllRead: () => sessions.markAllRead(),
        onTogglePin: async (sessionId, pinned) => {
          try {
            await sessions.updateMeta(sessionId, { pinned });
          } catch (error) {
            if (isDisconnected(error)) return;
            toast(i18n.t("conversation.overview.pinFailed", { message: errorText(error) }));
          }
        },
        onEditTags: (sessionId) => void ctx.commands.run("sessions.editTags", { sessionId }),
        onExportMarkdown: (sessionId) => void ctx.commands.run("sessions.exportMarkdown", { sessionId }),
        onToggleArchive: (sessionId, archived) =>
          void ctx.commands.run("sessions.toggleArchive", { sessionId, archived }),
        onStopTurn: stopSessionRun,
        onStopAllTurns: async (targets) => {
          const results = await Promise.all(
            targets.map((target) => stopSessionRun(target.sessionId, target.runningViaSubagent)),
          );
          let stopped = 0;
          let failed = 0;
          for (const outcome of results) {
            if (outcome === null) stopped += 1;
            else if (outcome !== "disconnected") failed += 1;
          }
          return { stopped, failed };
        },
        onCopy: copy,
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
        onEdit: (sessionId, turnId, text, attachments) => actions.edit(sessionId, turnId, text, attachments),
        onRewrite: (sessionId, turnId) => void actions.fork(sessionId, turnId, "before"),
        onReadImageDataUrl: (resourceId, maxDimension) =>
          host
            .request("resource/readImageDataUrl", {
              resourceId,
              ...(maxDimension === undefined ? {} : { maxDimension }),
            })
            .then(
              (res) => res.dataUrl,
              () => null,
            ),
        onReadResourceText: (resourceId) =>
          host.request("resource/readText", { resourceId, maxBytes: 128 * 1024 }).then(
            (res) => res.text,
            () => null,
          ),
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
        sources: { connection: host.connection, modelSettingsCommand, newCommand, thinkingDisplay },
        formatDuration: (ms) => i18n.formatDuration(ms),
        onCopy: copy,
        onOpenExternal: (url) => void actions.openLink(url),
        onOpenModelSettings: (providerId) => void ctx.commands.run("models.openSettings", { providerId }),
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
    inject: ["panel", "models", "host", "sessions"],
    apply(inner: Context) {
      const panel = inner.panel;
      const models = inner.models;
      const innerHost = inner.host;
      const innerSessions = inner.sessions;
      const subagentsStore = createStore<readonly SubagentInfo[]>([]);
      let reloadGen = 0;
      let alive = true;
      inner.effect(() => () => {
        alive = false;
      });

      const reloadSubagents = async (): Promise<void> => {
        if (innerHost.connection.getSnapshot().state !== "connected") return;
        const gen = ++reloadGen;
        try {
          const res = await innerHost.request("subagents/list", {});
          if (!alive || gen !== reloadGen) return;
          subagentsStore.set(res.subagents);
        } catch {
          // Ignore transient errors while disconnected.
        }
      };

      innerHost.onConnected(() => {
        void reloadSubagents();
      });
      innerHost.onNotification("subagents/updated", () => {
        void reloadSubagents();
      });
      innerHost.onNotification("session/updated", () => {
        void reloadSubagents();
      });
      innerHost.onNotification("session/removed", () => {
        void reloadSubagents();
      });

      const tabDeps: SubagentsPanelTabDeps = {
        panesSource: innerSessions.panesSource,
        sessionsSource: innerSessions.listSource,
        subagentsSource: subagentsStore,
        providersSource: models.providersSource,
        connectionSource: innerHost.connection,
        asideOpenSource: shell.asideOpen,
        showTraceIconsSource: showTraceIcons,
        thinkingDisplaySource: thinkingDisplay,
        performanceUsageSource: performanceUsage,
        store,
        useItems: createKeyedItemsHook(itemsSource),
        renderSlot: renderEmbeddedSlot,
        t: i18n.t,
        formatDuration: (ms) => i18n.formatDuration(ms),
        formatRelativeTime: (timestamp) => i18n.formatRelativeTime(timestamp),
        onSetAsideSession: (sessionId) => innerSessions.setAsideSession(sessionId),
        onStopAll: async (parentSessionId) => {
          const res = await innerHost.request("subagents/stopAll", { parentSessionId });
          await reloadSubagents();
          return res.stoppedCount;
        },
        onResubscribe: (sessionId) => innerSessions.resubscribe(sessionId),
        onRetry: (sessionId, turnId) => void actions.retry(sessionId, turnId),
        onFork: (sessionId, turnId) => void actions.fork(sessionId, turnId, "after"),
        onOpenSession: (sessionId) => void ctx.commands.run("sessions.open", { sessionId }),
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
        const scopeId = rootProjectId ?? "global";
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
