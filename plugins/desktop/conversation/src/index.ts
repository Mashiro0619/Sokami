// Desktop plugin `conversation`: the main area — the new-session view, the title bar and the transcript of a session.

import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@sokami/contracts";
// Type only: brings in `models.openSettings` and `resource/*`.
import type {} from "@sokami/desktop-models";
import type {} from "@sokami/host-resources/protocol";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { createConversationActions } from "./actions.ts";
import { COPY_LAST_REPLY } from "./commands.ts";
import { AssistantMessage } from "./components/assistant-message.tsx";
import { ChatSettingsPage } from "./components/chat-settings-page.tsx";
import { MainArea } from "./components/main-area.tsx";
import { UserMessage } from "./components/user-message.tsx";
import type { AssistantItemInjected, ChatSettingsInjected, MainInjected, UserItemInjected } from "./entries.ts";
import { createItemsSource } from "./items-source.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { SHOW_TRACE_ICONS_KEY, showTraceIconsSchema, THINKING_DISPLAY_KEY, thinkingDisplaySchema } from "./settings.ts";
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

  settings.define(THINKING_DISPLAY_KEY, { schema: thinkingDisplaySchema, default: "preview" });
  settings.define(SHOW_TRACE_ICONS_KEY, { schema: showTraceIconsSchema, default: false });
  const thinkingDisplay = settings.source(THINKING_DISPLAY_KEY);
  const showTraceIcons = settings.source(SHOW_TRACE_ICONS_KEY);

  const store = createConversationViewStore();
  const actions = createConversationActions({
    request: (method, params) => host.request(method, params),
    store,
    current: () => sessions.currentSource.getSnapshot(),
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

  // A failed retry has nothing left to say once the session has a new turn.
  ctx.effect(() => sessions.currentSource.subscribe(() => actions.turnsChanged()));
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

  const newCommand = ctx.commands.state("sessions.new");
  const deleteCommand = ctx.commands.state("sessions.delete");
  const modelSettingsCommand = ctx.commands.state("models.openSettings");
  const copy = (text: string): Promise<boolean> => actions.copy(text);
  const openNew = (): void => void ctx.commands.run("sessions.new");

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
          connection: host.connection,
          items: itemsSource,
          deleteCommand,
          newCommand,
          showTraceIcons,
          thinkingDisplay,
        },
        formatDuration: (ms) => i18n.formatDuration(ms),
        onPickProject: (projectId) => void ctx.commands.run("sessions.new", { projectId }),
        onAddProject: () => void actions.addProject(),
        onSubmitRename: actions.submitRename,
        onDelete: (sessionId) => void ctx.commands.run("sessions.delete", { sessionId }),
        onNewSession: openNew,
        onResubscribe: (sessionId) => sessions.resubscribe(sessionId),
        onRetry: (sessionId, turnId) => void actions.retry(sessionId, turnId),
        onFork: (sessionId, turnId) => void actions.fork(sessionId, turnId, "after"),
        onOpenSession: (sessionId) => void ctx.commands.run("sessions.open", { sessionId }),
        onOpenInSplit: (sessionId) => void ctx.commands.run("sessions.openInSplit", { sessionId }),
        onCloseSplit: () => sessions.closeSplit(),
        onFocusPane: (pane) => sessions.focusPane(pane),
        onExitOverview: () => sessions.setViewMode("chat"),
        onStopTurn: (sessionId) => {
          const turnId = sessions.get(sessionId)?.lastTurn?.id;
          if (turnId === undefined) return;
          void host.request("turn/interrupt", { sessionId, turnId }).catch(() => {});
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
        sources: { connection: host.connection },
        formatRelativeTime: (timestamp) => i18n.formatRelativeTime(timestamp),
        onCopy: copy,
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
        sources: { connection: host.connection, thinkingDisplay, showTraceIcons },
        onSelectThinkingDisplay: (mode) => settings.set(THINKING_DISPLAY_KEY, mode),
        onToggleTraceIcons: (show) => settings.set(SHOW_TRACE_ICONS_KEY, show),
      }),
    },
    ChatSettingsPage,
  );
}
