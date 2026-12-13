// Desktop plugin `search`: full-text session search modal (`Ctrl+Shift+F`), sidebar button, settings section, and `ctx.search` service.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ItemId, ProjectId, SessionId, TurnId } from "@sokami/contracts";
// Type only: brings in desktop services, commands, slots, and Host protocol declarations.
import type {} from "@sokami/desktop-commands";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-conversation";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-projects";
import type { Target } from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type {} from "@sokami/desktop-slots";
import type { SearchDocKind, SearchModelToolScope } from "@sokami/host-search/protocol";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import "./commands.ts";
import { SearchDialog, type SearchOverlayState } from "./components/search-dialog.tsx";
import { SearchSettingsSection } from "./components/search-settings-section.tsx";
import { SidebarSearchButton } from "./components/sidebar-search-button.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { pushRecentQuery, removeRecentQuery } from "./search-helpers.ts";

export interface SearchClient {
  open(initialQuery?: string): void;
  close(): void;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    search: SearchClient;
  }
}

export const name = "search";
export const inject = ["host", "sessions", "projects", "settings", "shell", "commands", "slots", "i18n"];
export const Config = z.strictObject({});

class SearchGuiService extends Service implements SearchClient {
  private readonly openDialog: (initialQuery?: string) => void;
  private readonly closeDialog: () => void;

  constructor(ctx: Context, openDialog: (initialQuery?: string) => void, closeDialog: () => void) {
    super(ctx, "search");
    this.openDialog = openDialog;
    this.closeDialog = closeDialog;
  }

  open(initialQuery?: string): void {
    this.openDialog(initialQuery);
  }

  close(): void {
    this.closeDialog();
  }
}

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const sessions = ctx.sessions;
  const projects = ctx.projects;
  const settings = ctx.settings;
  const shell = ctx.shell;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const modelToolSrc = settings.source("search.modelToolEnabled");
  const defaultScopeSrc = settings.source("search.modelToolDefaultScope");

  const resolveProjectId = (target?: Target | null): ProjectId | null => {
    const t = target ?? sessions.currentSource.getSnapshot().current;
    if (t === null) return null;
    if (t.kind === "new") return t.projectId;
    return sessions.list().find((s) => s.id === t.sessionId)?.projectId ?? null;
  };

  const resolveSessionId = (target?: Target | null): SessionId | null => {
    const t = target ?? sessions.currentSource.getSnapshot().current;
    return t?.kind === "session" ? t.sessionId : null;
  };

  const stateStore = createStore<SearchOverlayState>({
    open: false,
    initialQuery: "",
    projectId: resolveProjectId(),
    sessionId: resolveSessionId(),
    recentQueries: [],
  });

  ctx.effect(() =>
    sessions.currentSource.subscribe(() => {
      stateStore.set({
        ...stateStore.getSnapshot(),
        projectId: resolveProjectId(),
        sessionId: resolveSessionId(),
      });
    }),
  );

  const connectedStore = createStore<boolean>(host.connection.getSnapshot().state === "connected");
  ctx.effect(() =>
    host.connection.subscribe(() => {
      connectedStore.set(host.connection.getSnapshot().state === "connected");
    }),
  );

  const openDialog = (initialQuery?: string): void => {
    stateStore.set({
      ...stateStore.getSnapshot(),
      open: true,
      initialQuery: initialQuery ?? "",
      projectId: resolveProjectId(),
      sessionId: resolveSessionId(),
    });
  };
  const closeDialog = (): void => {
    stateStore.set({ ...stateStore.getSnapshot(), open: false, initialQuery: "" });
  };
  const recordRecentQuery = (query: string): void => {
    const prev = stateStore.getSnapshot();
    const next = pushRecentQuery(prev.recentQueries, query);
    stateStore.set({ ...prev, recentQueries: next });
  };
  const deleteRecentQuery = (query: string): void => {
    const prev = stateStore.getSnapshot();
    stateStore.set({ ...prev, recentQueries: removeRecentQuery(prev.recentQueries, query) });
  };
  const clearRecentQueries = (): void => {
    const prev = stateStore.getSnapshot();
    if (prev.recentQueries.length === 0) return;
    stateStore.set({ ...prev, recentQueries: [] });
  };

  const revealAndOpen = (
    sessionId: SessionId,
    turnId: TurnId | null | undefined,
    inSplit: boolean,
    expandTraces?: boolean,
    itemId?: ItemId,
  ): void => {
    if (turnId !== null && turnId !== undefined) {
      void ctx.commands.run("conversation.revealTurn", {
        sessionId,
        turnId,
        ...(itemId ? { itemId } : {}),
        ...(expandTraces === true ? { expandTraces: true } : {}),
      });
    }
    shell.showView("workbench");
    if (inSplit) sessions.openInSplit(sessionId);
    else sessions.open(sessionId);
  };

  const copyExcerpt = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      toast.error(i18n.t("search.dialog.copyFailed"));
      return false;
    }
  };

  new SearchGuiService(ctx, openDialog, closeDialog);

  ctx.commands.register({
    id: "search.open",
    title: "search.command.open",
    keys: ["Ctrl+Shift+F"],
    allowInModal: true,
    run: async (args) => {
      if (stateStore.getSnapshot().open && args?.initialQuery === undefined) {
        closeDialog();
        return;
      }
      // Do not stack Search on top of non-switchable business dialogs/sheets (e.g., ToolSheet, Lightbox).
      if (
        typeof document !== "undefined" &&
        document.querySelector('[data-sokami-modal]:not([hidden]):not([data-sokami-overlay="top-level"])') !== null
      ) {
        return;
      }
      // Close other top-level overlays when switching via global shortcut (bind `this` on `CommandsService`).
      const runAny = ctx.commands.run.bind(ctx.commands) as (id: string) => Promise<unknown>;
      void runAny("palette.close").catch(() => {});
      await runAny("settings.close").catch(() => {});
      // If Settings stayed open due to an unsaved-changes guard, keep focus on its confirmation dialog.
      const stateAny = ctx.commands.state.bind(ctx.commands) as (id: string) => { getSnapshot(): { enabled: boolean } };
      if (stateAny("settings.close").getSnapshot().enabled) return;
      openDialog(args?.initialQuery);
    },
  });
  ctx.commands.register({
    id: "search.close",
    title: "search.command.close",
    enabled: () => stateStore.getSnapshot().open,
    watch: [stateStore],
    allowCustomKeybinding: false,
    run: () => closeDialog(),
  });

  const openCommandSource = ctx.commands.state("search.open");

  ctx.slots.register(
    {
      name: "shell.overlay",
      id: "search-dialog",
      order: 20,
      inject: () => ({
        sources: {
          state: stateStore,
          connected: connectedStore,
          sessions: sessions.listSource,
          projects: projects.listSource,
        },
        formatRelativeTime: (timestamp: number, now?: number) => i18n.formatRelativeTime(timestamp, now),
        onClose: closeDialog,
        onRecordRecentQuery: recordRecentQuery,
        onRemoveRecentQuery: deleteRecentQuery,
        onClearRecentQueries: clearRecentQueries,
        onQuery: (
          params: {
            query: string;
            projectId?: ProjectId | null;
            sessionId?: SessionId;
            includeToolOutputs?: boolean;
            includeArchived?: boolean;
            includeSubagents?: boolean;
            kinds?: SearchDocKind[];
            limit?: number;
          },
          signal: AbortSignal,
        ) => host.request("search/query", params, { signal }),
        onStatus: async () => (await host.request("search/status", {})).status,
        onOpenSession: (sessionId: SessionId, turnId?: TurnId | null, expandTraces?: boolean, itemId?: ItemId) =>
          revealAndOpen(sessionId, turnId, false, expandTraces, itemId),
        onOpenInSplit: (sessionId: SessionId, turnId?: TurnId | null, expandTraces?: boolean, itemId?: ItemId) =>
          revealAndOpen(sessionId, turnId, true, expandTraces, itemId),
        onCopyExcerpt: copyExcerpt,
      }),
    },
    SearchDialog,
  );

  ctx.slots.register(
    {
      name: "workbench.sidebar.top",
      id: "search-trigger",
      order: 20,
      inject: () => ({
        sources: {
          openCommand: openCommandSource,
        },
        onOpen: () => openDialog(),
      }),
    },
    SidebarSearchButton,
  );

  ctx.slots.register(
    {
      name: "settings.chat.section",
      id: "search-settings",
      order: 40,
      inject: () => ({
        sources: {
          connected: connectedStore,
          modelToolEnabled: modelToolSrc,
          modelToolDefaultScope: defaultScopeSrc,
        },
        onSetModelToolEnabled: async (enabled: boolean) => {
          await settings.set("search.modelToolEnabled", enabled);
        },
        onSetModelToolDefaultScope: async (scope: SearchModelToolScope) => {
          await settings.set("search.modelToolDefaultScope", scope);
        },
        onStatus: async () => (await host.request("search/status", {})).status,
        onRebuild: async () => (await host.request("search/rebuild", {})).status,
      }),
    },
    SearchSettingsSection,
  );
}
