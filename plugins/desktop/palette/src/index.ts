// Desktop plugin `palette`: global `Ctrl+K` Command Palette and `shortcuts` Settings page.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId, SessionId } from "@sokami/contracts";
// Type only: brings in desktop services, commands, and slots.
import type { CommandId } from "@sokami/desktop-commands";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-i18n";
import type { ModelChoice, ModelsClient } from "@sokami/desktop-models";
import type {} from "@sokami/desktop-permissions";
import type {} from "@sokami/desktop-projects";
import type { Target } from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type {} from "@sokami/desktop-slots";
import type { ModelProvider } from "@sokami/host-models/protocol";
import type { PermissionCapabilities, PermissionMode } from "@sokami/host-permissions/protocol";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import "./commands.ts";
import { CommandPalette } from "./components/command-palette.tsx";
import { ShortcutsSettingsPage } from "./components/shortcuts-settings-page.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

export const name = "palette";
export const inject = ["commands", "sessions", "projects", "shell", "slots", "i18n"];
export const Config = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const commands = ctx.commands;
  const sessions = ctx.sessions;
  const projects = ctx.projects;
  const shell = ctx.shell;
  ctx.i18n.register("zh-CN", zhCN);
  ctx.i18n.register("en-US", enUS);

  const openStore = createStore<boolean>(false);
  const providersStore = createStore<readonly ModelProvider[]>([]);
  const connectedStore = createStore<boolean>(false);

  let modelsClient: Pick<ModelsClient, "providersSource" | "selectionFor" | "pick"> | undefined;
  const permissions = createStore<Readonly<Record<string, PermissionCapabilities | null | undefined>>>({});
  let modeClient: Context["permissionModes"] | undefined;
  ctx.plugin({
    name: "palette-permissions",
    inject: ["permissionModes"],
    apply(inner: Context) {
      modeClient = inner.permissionModes;
      const source = modeClient.source;
      const sync = () => permissions.set(source.getSnapshot().modes);
      sync();
      inner.effect(() => source.subscribe(sync));
      inner.effect(() => () => {
        modeClient = undefined;
        permissions.set({});
      });
    },
  });

  ctx.plugin({
    name: "palette-models",
    inject: ["models"],
    apply(inner: Context) {
      modelsClient = inner.models;
      providersStore.set(inner.models.providersSource.getSnapshot());
      inner.effect(() =>
        inner.models.providersSource.subscribe(() => {
          providersStore.set(inner.models.providersSource.getSnapshot());
        }),
      );
      inner.effect(() => () => {
        modelsClient = undefined;
        providersStore.set([]);
      });
    },
  });

  ctx.plugin({
    name: "palette-host",
    inject: ["host"],
    apply(inner: Context) {
      connectedStore.set(inner.host.connection.getSnapshot().state === "connected");
      inner.effect(() =>
        inner.host.connection.subscribe(() => {
          connectedStore.set(inner.host.connection.getSnapshot().state === "connected");
        }),
      );
      inner.effect(() => () => {
        connectedStore.set(false);
      });
    },
  });

  const runCommandAny = (id: string, args?: unknown): void => {
    const run = commands.run.bind(commands) as (cmdId: CommandId, payload?: unknown) => Promise<unknown>;
    void run(id as CommandId, args).catch(() => {});
  };

  commands.register({
    id: "palette.open",
    title: "palette.command.open",
    keys: ["Ctrl+K"],
    allowInModal: true,
    run: async () => {
      if (openStore.getSnapshot()) {
        openStore.set(false);
        return;
      }
      // Do not stack the command palette on top of non-switchable business dialogs/sheets (e.g., ToolSheet, Lightbox).
      if (
        typeof document !== "undefined" &&
        document.querySelector('[data-sokami-modal]:not([hidden]):not([data-sokami-overlay="top-level"])') !== null
      ) {
        return;
      }
      runCommandAny("search.close");
      const run = commands.run.bind(commands) as (cmdId: CommandId, payload?: unknown) => Promise<unknown>;
      await run("settings.close" as CommandId).catch(() => {});
      // If Settings stayed open (e.g., unsaved-changes confirmation guard), yield instead of stacking palette on top.
      if (commands.state("settings.close" as CommandId).getSnapshot().enabled) return;
      openStore.set(true);
    },
  });

  commands.register({
    id: "palette.close",
    title: "palette.command.close",
    enabled: () => openStore.getSnapshot(),
    watch: [openStore],
    allowCustomKeybinding: false,
    run: () => {
      openStore.set(false);
    },
  });

  const openCommandSource = commands.state("palette.open");
  const settingsPagesSource = ctx.slots.entries("settings.page");

  ctx.slots.register(
    {
      name: "shell.overlay",
      id: "command-palette",
      order: 10,
      inject: () => ({
        sources: {
          open: openStore,
          openCommand: openCommandSource,
          registry: commands.registrySource,
          sessions: sessions.listSource,
          current: sessions.currentSource,
          projects: projects.listSource,
          settingsPages: settingsPagesSource,
          providers: providersStore,
          connected: connectedStore,
          permissions,
        },
        listCommands: () => commands.list(),
        getSelection: (target: Target) => modelsClient?.selectionFor(target) ?? null,
        onRunCommand: (id: string) => runCommandAny(id),
        onOpenSettingsPage: (page: string) => runCommandAny("settings.open", { page }),
        onOpenSearch: (initialQuery: string) => runCommandAny("search.open", { initialQuery }),
        onSelectModel: (target: Target, choice: ModelChoice) => {
          if (modelsClient === undefined) return;
          void modelsClient.pick(target, choice).catch((error: unknown) => {
            toast.error(
              ctx.i18n.t("palette.dialog.actionFailed", {
                message: error instanceof Error ? error.message : String(error),
              }),
            );
          });
        },
        onSetPermissionMode: (sessionId: SessionId, mode: PermissionMode) => {
          if (modeClient === undefined) return;
          void modeClient.pick(sessionId, mode).catch((error: unknown) => {
            toast.error(
              ctx.i18n.t("palette.dialog.actionFailed", {
                message: error instanceof Error ? error.message : String(error),
              }),
            );
          });
        },
        onRenameSession: (sessionId: SessionId) => {
          if (!shell.sidebarVisible.getSnapshot()) {
            void runCommandAny("shell.toggleSidebar");
          }
          setTimeout(() => runCommandAny("sessions.rename", { sessionId }), 30);
        },
        onToggleArchiveSession: (sessionId: SessionId, archived: boolean) => {
          void sessions.updateMeta(sessionId, { archived }).catch((error: unknown) => {
            toast.error(
              ctx.i18n.t("palette.dialog.actionFailed", {
                message: error instanceof Error ? error.message : String(error),
              }),
            );
          });
        },
        onExportSession: (sessionId: SessionId) => runCommandAny("sessions.exportMarkdown", { sessionId }),
        onOpenSession: (sessionId: SessionId) => {
          shell.showView("workbench");
          sessions.open(sessionId);
        },
        onNewProjectSession: (projectId: ProjectId) => {
          shell.showView("workbench");
          sessions.openNew(projectId);
        },
        onClose: () => openStore.set(false),
      }),
    },
    CommandPalette,
  );

  ctx.slots.register(
    {
      name: "settings.page",
      key: "shortcuts",
      order: 32,
      meta: {
        title: "palette.shortcuts.title",
        icon: "Keyboard",
        keywords: "palette.shortcuts.keywords",
      },
      inject: () => ({
        sources: {
          registry: commands.registrySource,
        },
        listCommands: () => commands.list(),
        conflictsFor: (key: string, excludeId?: string) => commands.conflictsFor(key, excludeId),
        keyFromEvent: (event: KeyboardEvent) => commands.keyFromEvent(event),
        isReservedKey: (key: string) => commands.isReservedKey(key),
        onSetKeybinding: (id: string, keys: readonly string[]) => commands.setKeybinding(id, keys),
        onSetKeybindings: (updates: Readonly<Record<string, readonly string[]>>) => commands.setKeybindings(updates),
        onResetKeybinding: (id: string) => commands.resetKeybinding(id),
        onResetAllKeybindings: () => commands.resetAllKeybindings(),
      }),
    },
    ShortcutsSettingsPage,
  );
}
