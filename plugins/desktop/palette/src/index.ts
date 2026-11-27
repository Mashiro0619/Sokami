// Desktop plugin `palette`: global `Ctrl+K` Command Palette and `shortcuts` Settings page.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId, SessionId } from "@sokami/contracts";
// Type only: brings in desktop services, commands, and slots.
import type { CommandId } from "@sokami/desktop-commands";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-projects";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type {} from "@sokami/desktop-slots";
import { createStore } from "@sokami/store";
import { z } from "zod";
import "./commands.ts";
import { CommandPalette } from "./components/command-palette.tsx";
import { ShortcutsSettingsPage } from "./components/shortcuts-settings-page.tsx";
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

  const openStore = createStore<boolean>(false);

  commands.register({
    id: "palette.open",
    title: "palette.command.open",
    keys: ["Ctrl+K"],
    run: () => {
      openStore.set(true);
    },
  });

  const openCommandSource = commands.state("palette.open");

  ctx.slots.register(
    {
      name: "shell.overlay",
      id: "command-palette",
      order: 10,
      inject: () => ({
        openSource: openStore,
        openCommandSource,
        registrySource: commands.registrySource,
        sessionsSource: sessions.listSource,
        projectsSource: projects.listSource,
        listCommands: () => commands.list(),
        onRunCommand: (id: string) => {
          void (commands.run as (cmdId: CommandId) => Promise<unknown>)(id as CommandId);
        },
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
        registrySource: commands.registrySource,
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
