// Desktop plugin `settings`: ctx.settings, the mirror of the Host's settings, and the frame of the settings view.

import type { Context } from "@deepseek-ai/cordis";
import type {} from "@sokami/host-settings/protocol";
import { z } from "zod";
import { createSettingsCommands } from "./commands.ts";
import { SettingsEntry } from "./components/settings-entry.tsx";
import { SettingsView } from "./components/settings-view.tsx";
import { type EntryInjected, VIEW_CHILDREN, type ViewInjected } from "./entries.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createSettingsModel } from "./model.ts";
import { SettingsService } from "./service.ts";
import type {} from "./slots.ts";
import type { SettingsModel } from "./types.ts";
import { createSettingsViewStore } from "./view-store.ts";

export type { SettingsPageIcon } from "./icons.ts";
export type { SettingsPageMeta, SettingsPageProps } from "./slots.ts";
export type { SettingsModel, SettingsStatus, ViewSettingDefinition, ViewSettingKey } from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    settings: SettingsModel;
  }
}

export const name = "settings";
export const inject = ["host", "slots", "commands", "i18n", "shell"];

export const Config = z.strictObject({});

/** Creates the mirror and keeps it in step with the Host, then registers the commands and the two components. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const shell = ctx.shell;
  ctx.i18n.register("zh-CN", zhCN);

  const model = createSettingsModel({
    read: async () => (await host.request("settings/get", {})).values,
    write: async (key, value) => {
      await host.request("settings/set", { key, value });
    },
    logWarn: (message, fields) => logger.warn(message, fields),
    logError: (message, fields) => logger.error(message, fields),
  });
  new SettingsService(ctx, model);
  // The notification first: nothing that changes after the read's response is missed.
  host.onNotification("settings/changed", ({ key, value }) => model.applyChange(key, value));
  // The first read and the read after every reconnect are the same path.
  host.onConnected(() => model.load());

  const store = createSettingsViewStore();
  const pages = ctx.slots.entries("settings.page");
  const commands = createSettingsCommands({
    shell,
    store,
    pages: () => pages.getSnapshot().map((page) => page.key),
    logWarn: (message, fields) => logger.warn(message, fields),
  });
  ctx.commands.register({
    id: "settings.open",
    title: "settings.command.open",
    keys: ["Ctrl+,"],
    run: commands.open,
  });
  ctx.commands.register({
    id: "settings.close",
    title: "settings.command.close",
    keys: ["Esc"],
    enabled: commands.closeEnabled,
    watch: [shell.view],
    run: commands.close,
  });

  const openState = ctx.commands.state("settings.open");
  const closeState = ctx.commands.state("settings.close");
  ctx.slots.register(
    {
      name: "shell.view",
      key: "settings",
      children: VIEW_CHILDREN,
      store,
      inject: (): ViewInjected => ({
        sources: { pages, status: model.status, loadError: model.loadError, close: closeState },
        onClose: () => void ctx.commands.run("settings.close"),
        onRetry: () => void model.load(),
      }),
    },
    SettingsView,
  );
  ctx.slots.register(
    {
      name: "workbench.sidebar.bottom",
      id: "settings",
      order: 10,
      inject: (): EntryInjected => ({
        sources: { open: openState },
        onOpen: () => void ctx.commands.run("settings.open"),
      }),
    },
    SettingsEntry,
  );
}
