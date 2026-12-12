// Desktop plugin `plugin-manager`: Settings page for zero-build TS/TSX external plugins, safe-mode UX, and startup failure toasts.

import type { Context } from "@deepseek-ai/cordis";
import type {} from "@sokami/desktop-commands";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-native";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-slots";
import type {
  PluginInstallSource,
  PluginScaffoldTarget,
  PluginScaffoldTemplate,
} from "@sokami/host-plugin-manager/protocol";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { PluginsSettingsPage } from "./components/plugins-settings-page.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { INITIAL_PLUGIN_VIEW_STATE, type PluginManagerViewState, recordInstallJobProgress } from "./state.ts";

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "plugins.openSettings": undefined;
  }
}

export const name = "plugin-manager";
export const inject = ["host", "native", "commands", "slots", "i18n"] as const;
export const Config = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const { host, native, commands, slots, i18n, logger } = ctx;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const viewStore = createStore<PluginManagerViewState>(INITIAL_PLUGIN_VIEW_STATE);
  const connectedStore = createStore<boolean>(host.connection.getSnapshot().state === "connected");
  let notifiedBootToast = false;
  let refreshSeq = 0;

  ctx.effect(() =>
    host.connection.subscribe(() => {
      connectedStore.set(host.connection.getSnapshot().state === "connected");
    }),
  );

  const openPluginsSettings = (): void => {
    void commands.run("settings.open", { page: "plugins" }).catch((err: unknown) => {
      logger.warn("failed to open plugins settings page", { error: err });
    });
  };

  const refresh = async (checkBootToast = false): Promise<void> => {
    const seq = ++refreshSeq;
    viewStore.update((prev) => ({ ...prev, loading: true, loadError: null }));
    try {
      const res = await host.request("plugin/list", {});
      if (seq !== refreshSeq) return;
      viewStore.update((prev) => ({
        loading: false,
        loadError: null,
        safeMode: res.safeMode,
        ...(res.safeModeReason !== undefined ? { safeModeReason: res.safeModeReason } : {}),
        pluginsDir: res.pluginsDir,
        pendingRestart: res.pendingRestart,
        pendingRestartIds: res.pendingRestartIds,
        plugins: res.plugins,
        bundled: res.bundled,
        jobs: prev.jobs,
      }));

      if (checkBootToast && !notifiedBootToast) {
        if (res.safeMode && res.safeModeReason === "crash_guard") {
          notifiedBootToast = true;
          toast.warning(i18n.t("plugin-manager.toast.bootCrashGuard"), {
            action: {
              label: i18n.t("plugin-manager.action.openPluginsPage"),
              onClick: openPluginsSettings,
            },
          });
        } else {
          const failedCount = res.plugins.filter((p) => p.enabled && p.state === "failed").length;
          if (failedCount > 0) {
            notifiedBootToast = true;
            toast.error(i18n.t("plugin-manager.toast.bootFailures", { count: failedCount }), {
              action: {
                label: i18n.t("plugin-manager.action.openPluginsPage"),
                onClick: openPluginsSettings,
              },
            });
          }
        }
      }
    } catch (error) {
      if (seq !== refreshSeq) return;
      viewStore.update((prev) => ({
        ...prev,
        loading: false,
        loadError: error instanceof Error ? error.message : String(error),
      }));
    }
  };

  host.onNotification("plugin/changed", (payload) => {
    void refresh(payload.reason === "boot" || payload.reason === "desktop_reported");
  });

  host.onNotification("plugin/installProgress", (event) => {
    viewStore.update((prev) => ({
      ...prev,
      jobs: recordInstallJobProgress(prev.jobs, event),
    }));
  });

  host.onConnected(() => refresh(true));

  commands.register({
    id: "plugins.openSettings",
    title: "plugin-manager.command.open",
    run: openPluginsSettings,
  });

  slots.register(
    {
      name: "settings.page",
      key: "plugins",
      order: 28,
      meta: {
        title: "plugin-manager.settings.title",
        icon: "Puzzle",
        keywords: "plugin-manager.settings.keywords",
      },
      inject: () => ({
        sources: {
          view: viewStore,
          connected: connectedStore,
        },
        onRefresh: () => refresh(false),
        onPickFolder: (title: string) => native.dialog.pickFolder({ title }),
        onPickArchive: async (title: string, filterLabel: string) => {
          const picked = await native.dialog.pickFiles({
            title,
            multiple: false,
            filters: [{ name: filterLabel, extensions: ["zip", "tgz", "gz", "tar"] }],
          });
          return picked[0] ?? null;
        },
        onOpenPluginsDir: () => native.shell.openFolder("plugins"),
        onShowInFolder: (path: string) => native.shell.showItemInFolder(path),
        onSyncTypes: async () => {
          await host.request("plugin/syncTypes", {});
        },
        onRelaunch: (options?: { readonly safeMode?: boolean }) => native.app.relaunch(options),
        onOpenExtensionPage: (pageKey: string) => {
          void commands.run("settings.open", { page: pageKey }).catch(() => {});
        },
        hasExtensionPage: (pageKey: string) =>
          slots
            .entries("settings.page")
            .getSnapshot()
            .some((entry) => entry.key === pageKey),
        onInspect: (source: PluginInstallSource) => host.request("plugin/inspect", { source }),
        onInstall: (params: {
          readonly source: PluginInstallSource;
          readonly acceptRisk?: boolean;
          readonly overwrite?: boolean;
          readonly jobId: string;
        }) => host.request("plugin/install", params),
        onCancelInstall: async (jobId: string) => {
          await host.request("plugin/cancelInstall", { jobId });
        },
        onInstallBundled: (bundledId: string) => host.request("plugin/installBundled", { bundledId }),
        onReload: (id: string) => host.request("plugin/reload", { id }),
        onSetEnabled: (id: string, enabled: boolean) => host.request("plugin/setEnabled", { id, enabled }),
        onCheckUpdate: (id: string) => host.request("plugin/checkUpdate", { id }),
        onUpdate: (id: string) => host.request("plugin/update", { id }),
        onRevert: (id: string) => host.request("plugin/revert", { id }),
        onUninstall: (id: string, deleteData: boolean) => host.request("plugin/uninstall", { id, deleteData }),
        onCancelUninstall: async (id: string) => {
          await host.request("plugin/cancelUninstall", { id });
        },
        onSetExemption: async (id: string, exempt: boolean) => {
          await host.request("plugin/setCompatibilityExemption", {
            id,
            exempt,
            ...(exempt ? { acceptRisk: true } : {}),
          });
        },
        onApproveBuilds: (id: string, packages: readonly string[]) =>
          host.request("plugin/approveBuilds", { id, packages }),
        onScaffold: async (params: {
          readonly id: string;
          readonly displayName: string;
          readonly description?: string;
          readonly target: PluginScaffoldTarget;
          readonly template?: PluginScaffoldTemplate;
          readonly linkAndLoad: boolean;
        }) => {
          await host.request("plugin/scaffold", params);
        },
      }),
    },
    PluginsSettingsPage,
  );
}
