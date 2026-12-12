// Desktop plugin `settings`: ctx.settings, the mirror of the Host's settings, and the settings modal dialog.

import type { Context } from "@deepseek-ai/cordis";
import type {} from "@sokami/host-settings/protocol";
import { z } from "zod";
import { createSettingsCommands } from "./commands.ts";
import { SettingsEntry } from "./components/settings-entry.tsx";
import { SettingsView } from "./components/settings-view.tsx";
import { type EntryInjected, VIEW_CHILDREN, type ViewInjected } from "./entries.ts";
import { createPageGuardRegistry } from "./guards.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createSettingsModel } from "./model.ts";
import { SettingsService } from "./service.ts";
import type {} from "./slots.ts";
import type { SettingsModel } from "./types.ts";
import { createSettingsViewStore } from "./view-store.ts";

export type { SettingsPageIcon } from "./icons.ts";
export type { SettingsPageMeta, SettingsPageProps } from "./slots.ts";
export type {
  SettingsModel,
  SettingsPageGuard,
  SettingsStatus,
  ViewSettingDefinition,
  ViewSettingKey,
} from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    settings: SettingsModel;
  }
}

export const name = "settings";
export const inject = ["host", "slots", "commands", "i18n"];

export const Config = z.strictObject({});

/** Creates the mirror and keeps it in step with the Host, then registers the commands and the two components. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  ctx.i18n.register("zh-CN", zhCN);
  ctx.i18n.register("en-US", enUS);

  const model = createSettingsModel({
    read: async () => (await host.request("settings/get", {})).values,
    write: async (key, value) => {
      await host.request("settings/set", { key, value });
    },
    logWarn: (message, fields) => logger.warn(message, fields),
    logError: (message, fields) => logger.error(message, fields),
  });
  const guards = createPageGuardRegistry();

  new SettingsService(ctx, model, guards.register);
  // The notification first: nothing that changes after the read's response is missed.
  host.onNotification("settings/changed", ({ key, value }) => model.applyChange(key, value));
  // The first read and the read after every reconnect are the same path.
  host.onConnected(() => model.load());

  const store = createSettingsViewStore();
  const pages = ctx.slots.entries("settings.page");
  let origin: WeakRef<HTMLElement> | undefined;
  const runAny = ctx.commands.run.bind(ctx.commands) as (id: string) => Promise<unknown>;
  const commands = createSettingsCommands({
    store,
    pages: () => pages.getSnapshot().map((page) => page.key),
    isPageDirty: guards.isDirty,
    beforeOpen: () => {
      // Do not stack Settings on top of non-switchable business dialogs (e.g., Tags, Context Inspector, Worktree Sheet).
      if (
        typeof document !== "undefined" &&
        document.querySelector('[data-sokami-modal]:not([hidden]):not([data-sokami-overlay="top-level"])') !== null
      ) {
        return false;
      }
      // Page-specific autofocus can run before the dialog captures its own return target.
      const active = typeof document === "undefined" ? null : document.activeElement;
      origin = active && active instanceof HTMLElement && active !== document.body ? new WeakRef(active) : undefined;
      // Mutually close switchable top-level overlays (`Ctrl+K` palette and `Ctrl+Shift+F` search) when switching.
      void runAny("palette.close").catch(() => {});
      void runAny("search.close").catch(() => {});
      return true;
    },
    logWarn: (message, fields) => logger.warn(message, fields),
  });
  ctx.commands.register({
    id: "settings.open",
    title: "settings.command.open",
    keys: ["Ctrl+,"],
    allowInModal: true,
    run: commands.open,
  });
  ctx.commands.register({
    id: "settings.close",
    title: "settings.command.close",
    enabled: commands.closeEnabled,
    watch: [store],
    run: commands.close,
  });

  const openState = ctx.commands.state("settings.open");
  ctx.slots.register(
    {
      name: "shell.overlay",
      id: "settings",
      order: 10,
      children: VIEW_CHILDREN,
      store,
      inject: (): ViewInjected => ({
        sources: { pages, status: model.status, loadError: model.loadError },
        isPageDirty: guards.isDirty,
        discardPage: guards.discard,
        returnFocus: () => {
          const target = origin?.deref();
          return target?.isConnected && !target.matches(":disabled") && target.getClientRects().length > 0
            ? target
            : true;
        },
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
