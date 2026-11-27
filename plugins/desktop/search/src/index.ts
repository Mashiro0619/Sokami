// Desktop plugin `search`: full-text session search modal (`Ctrl+Shift+F`), sidebar button, and `ctx.search` service.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ProjectId, SessionId } from "@sokami/contracts";
// Type only: brings in desktop services, commands, slots, and Host protocol declarations.
import type {} from "@sokami/desktop-commands";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-i18n";
import type { Target } from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type {} from "@sokami/desktop-slots";
import type {} from "@sokami/host-search/protocol";
import { createStore } from "@sokami/store";
import { z } from "zod";
import "./commands.ts";
import { SearchDialog, type SearchOverlayState } from "./components/search-dialog.tsx";
import { SidebarSearchButton } from "./components/sidebar-search-button.tsx";
import { zhCN } from "./locales/zh-CN.ts";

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
export const inject = ["host", "sessions", "settings", "shell", "commands", "slots", "i18n"];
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
  const settings = ctx.settings;
  const shell = ctx.shell;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);

  const modelToolSrc = settings.source("search.modelToolEnabled");

  const resolveProjectId = (target?: Target | null): ProjectId | null => {
    const t = target ?? sessions.currentSource.getSnapshot().current;
    if (t === null) return null;
    if (t.kind === "new") return t.projectId;
    return sessions.list().find((s) => s.id === t.sessionId)?.projectId ?? null;
  };

  const stateStore = createStore<SearchOverlayState>({
    open: false,
    initialQuery: "",
    projectId: resolveProjectId(),
    modelToolEnabled: modelToolSrc.getSnapshot() ?? true,
  });

  ctx.effect(() =>
    modelToolSrc.subscribe(() => {
      stateStore.set({
        ...stateStore.getSnapshot(),
        modelToolEnabled: modelToolSrc.getSnapshot() ?? true,
      });
    }),
  );
  ctx.effect(() =>
    sessions.currentSource.subscribe(() => {
      stateStore.set({
        ...stateStore.getSnapshot(),
        projectId: resolveProjectId(),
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
    });
  };
  const closeDialog = (): void => {
    stateStore.set({ ...stateStore.getSnapshot(), open: false, initialQuery: "" });
  };

  new SearchGuiService(ctx, openDialog, closeDialog);

  ctx.commands.register({
    id: "search.open",
    title: "search.command.open",
    keys: ["Ctrl+Shift+F"],
    run: (args) => openDialog(args?.initialQuery),
  });

  const openCommandSource = ctx.commands.state("search.open");

  ctx.slots.register(
    {
      name: "shell.overlay",
      id: "search-dialog",
      order: 20,
      inject: () => ({
        stateSource: stateStore,
        connectedSource: connectedStore,
        openCommandSource,
        onClose: closeDialog,
        onQuery: (params: {
          query: string;
          projectId?: ProjectId | null;
          includeToolOutputs?: boolean;
          limit?: number;
        }) => host.request("search/query", params),
        onStatus: async () => (await host.request("search/status", {})).status,
        onRebuild: async () => (await host.request("search/rebuild", {})).status,
        onSetModelToolEnabled: async (enabled: boolean) => {
          await settings.set("search.modelToolEnabled", enabled);
        },
        onOpenSession: (sessionId: SessionId) => {
          shell.showView("workbench");
          sessions.open(sessionId);
        },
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
        openCommandSource,
        onOpen: () => openDialog(),
      }),
    },
    SidebarSearchButton,
  );
}
