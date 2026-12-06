// Desktop plugin `remote`: Settings page for configuring the remote Host WebSocket/WSS server,
// generating single-use pairing codes, and viewing/revoking paired remote devices.

import type { Context } from "@deepseek-ai/cordis";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-slots";
import type { RemoteStatus } from "@sokami/host-remote/protocol";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import {
  type RemoteConfigDraft,
  type RemoteSettingsInjected,
  RemoteSettingsPage,
} from "./components/remote-settings-page.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createRemoteViewStore } from "./store.ts";

export const name = "remote";
export const inject = ["host", "settings", "slots", "i18n"] as const;
export const Config = z.strictObject({});

const DEVICES_NOTIFY_DEBOUNCE_MS = 150;

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const { host, settings, slots, i18n } = ctx;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const viewStore = createRemoteViewStore();
  const connectedStore = createStore(host.connection.getSnapshot().state === "connected");
  let alive = true;
  let pageMounted = false;
  let statusSeq = 0;
  let devicesSeq = 0;
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let discardFn = (): void => {};

  ctx.effect(() => () => {
    alive = false;
    if (notifyTimer !== undefined) {
      clearTimeout(notifyTimer);
      notifyTimer = undefined;
    }
  });

  const refresh = async (): Promise<void> => {
    const sSeq = ++statusSeq;
    const dSeq = ++devicesSeq;
    if (host.connection.getSnapshot().state !== "connected") {
      viewStore.setLoading(false);
      return;
    }
    viewStore.setLoading(true);
    try {
      const includeRevoked = viewStore.get().includeRevoked;
      const [statusRes, devicesRes] = await Promise.all([
        host.request("remote/status", {}),
        host.request("remote/listDevices", { includeRevoked }),
      ]);
      if (!alive || sSeq !== statusSeq || dSeq !== devicesSeq) return;
      viewStore.setSnapshot(statusRes.status, devicesRes.devices);
    } catch (error) {
      if (!alive || sSeq !== statusSeq) return;
      viewStore.setError(errText(error));
    }
  };

  const refreshDevices = async (includeRevoked: boolean): Promise<void> => {
    const dSeq = ++devicesSeq;
    if (host.connection.getSnapshot().state !== "connected") return;
    try {
      const res = await host.request("remote/listDevices", { includeRevoked });
      if (!alive || dSeq !== devicesSeq) return;
      viewStore.setDevices(res.devices);
    } catch (error) {
      if (!alive || dSeq !== devicesSeq) return;
      toast.error(i18n.t("remote.error.actionFailed", { message: errText(error) }));
    }
  };

  const scheduleDevicesRefresh = (): void => {
    if (!pageMounted || !alive) return;
    if (notifyTimer !== undefined) clearTimeout(notifyTimer);
    notifyTimer = setTimeout(() => {
      notifyTimer = undefined;
      if (!alive || !pageMounted) return;
      void refreshDevices(viewStore.get().includeRevoked);
    }, DEVICES_NOTIFY_DEBOUNCE_MS);
  };

  ctx.effect(() =>
    host.connection.subscribe(() => {
      const isConnected = host.connection.getSnapshot().state === "connected";
      connectedStore.set(isConnected);
      if (!isConnected) {
        viewStore.reset();
      }
    }),
  );

  ctx.effect(() =>
    host.onConnected(() => {
      connectedStore.set(true);
      if (pageMounted) {
        void refresh();
      }
    }),
  );

  ctx.effect(() =>
    host.onNotification("remote/updated", ({ status }) => {
      if (!alive) return;
      statusSeq += 1;
      viewStore.setStatus(status);
      // Avoid fanning out `remote/listDevices` RPCs across up to 16 background windows when Settings is closed.
      scheduleDevicesRefresh();
    }),
  );

  settings.registerPageGuard("remote", {
    isDirty: () => dirty,
    discard: () => {
      discardFn();
      dirty = false;
    },
  });

  const saveConfig = async (draft: RemoteConfigDraft): Promise<RemoteStatus> => {
    const seq = ++statusSeq;
    // Atomic single RPC prevents transient plaintext exposure, intermediate TLS errors, and multi-restarts.
    const res = await host.request("remote/updateConfig", {
      host: draft.host,
      port: draft.port,
      tlsCertPath: draft.tlsCertPath,
      tlsKeyPath: draft.tlsKeyPath,
      allowedOrigins: draft.allowedOrigins,
    });
    if (alive && seq === statusSeq) {
      viewStore.setStatus(res.status);
    }
    return res.status;
  };

  slots.register(
    {
      name: "settings.page",
      key: "remote",
      order: 30,
      meta: {
        title: "remote.settings.title",
        icon: "Globe",
        keywords: "remote.settings.keywords",
      },
      inject: (): RemoteSettingsInjected => ({
        sources: {
          view: viewStore.source,
          connected: connectedStore,
          locale: i18n.locale,
          host: settings.source("remote.host"),
          port: settings.source("remote.port"),
          enabled: settings.source("remote.enabled"),
          serveWeb: settings.source("remote.serveWeb"),
          tlsCertPath: settings.source("remote.tlsCertPath"),
          tlsKeyPath: settings.source("remote.tlsKeyPath"),
          allowedOrigins: settings.source("remote.allowedOrigins"),
        },
        onMountChange: (mounted) => {
          pageMounted = mounted;
          if (mounted && host.connection.getSnapshot().state === "connected") {
            void refresh();
          } else if (!mounted && notifyTimer !== undefined) {
            clearTimeout(notifyTimer);
            notifyTimer = undefined;
          }
        },
        onRefresh: refresh,
        onToggleEnabled: async (enabled) => {
          const seq = ++statusSeq;
          const res = await host.request("remote/updateConfig", { enabled });
          if (alive && seq === statusSeq) viewStore.setStatus(res.status);
        },
        onToggleServeWeb: async (serveWeb) => {
          const seq = ++statusSeq;
          const res = await host.request("remote/updateConfig", { serveWeb });
          if (alive && seq === statusSeq) viewStore.setStatus(res.status);
        },
        onSaveConfig: saveConfig,
        onGenerateCode: async () => {
          try {
            const res = await host.request("remote/createPairingCode", {});
            if (!alive) return;
            viewStore.setIssuedCode(res);
          } catch (error) {
            if (!alive) return;
            toast.error(i18n.t("remote.error.actionFailed", { message: errText(error) }));
          }
        },
        onCancelCode: async () => {
          try {
            await host.request("remote/cancelPairingCode", {});
            if (!alive) return;
            viewStore.setIssuedCode(null);
            toast.info(i18n.t("remote.pair.cancelledToast"));
          } catch (error) {
            if (!alive) return;
            toast.error(i18n.t("remote.error.actionFailed", { message: errText(error) }));
          }
        },
        onClearExpiredCode: (nowMs) => viewStore.clearExpiredCode(nowMs),
        onToggleIncludeRevoked: async (include) => {
          viewStore.setIncludeRevoked(include);
          await refreshDevices(include);
        },
        onRevokeDevice: async (deviceId) => {
          const res = await host.request("remote/revokeDevice", { deviceId });
          if (!alive) return;
          toast.success(i18n.t("remote.devices.revokedToast", { count: res.disconnected }));
          await refreshDevices(viewStore.get().includeRevoked);
        },
        onRevokeAll: async () => {
          const res = await host.request("remote/revokeAll", {});
          if (!alive) return;
          viewStore.setIssuedCode(null);
          toast.success(
            i18n.t("remote.devices.revokedAllToast", {
              devices: res.revokedCount,
              connections: res.disconnected,
            }),
          );
          await refreshDevices(viewStore.get().includeRevoked);
        },
        setDirtyState: (nextDirty, discard) => {
          dirty = nextDirty;
          discardFn = discard;
        },
      }),
    },
    RemoteSettingsPage,
  );
}
