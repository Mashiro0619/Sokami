// Desktop plugin `computer-use`: Composer session-grant toggle pill & Settings Doctor page.

import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@sokami/contracts";
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-slots";
import type {} from "@sokami/host-computer-use/protocol";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import {
  type ComputerUseGrantMap,
  ComputerUseToggle,
  type ComputerUseToggleInjected,
} from "./components/composer-toggle.tsx";
import {
  type ComputerUseDoctorStoreState,
  type ComputerUseSettingsInjected,
  ComputerUseSettingsPage,
} from "./components/settings-page.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

export const name = "computer-use";
export const inject = ["host", "settings", "slots", "i18n"] as const;
export const Config = z.strictObject({});

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const { host, settings, slots, i18n } = ctx;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const grantStore = createStore<ComputerUseGrantMap>({ grants: {} });
  const doctorStore = createStore<ComputerUseDoctorStoreState>({
    loading: false,
    installing: false,
    checked: false,
    error: null,
    report: null,
  });
  const loadedSessions = new Set<SessionId>();

  const binaryPathSource = settings.source("computer-use.binaryPath");

  const ensureGrantLoaded = (sessionId: SessionId): void => {
    if (loadedSessions.has(sessionId) || host.connection.getSnapshot().state !== "connected") return;
    loadedSessions.add(sessionId);
    void host
      .request("computerUse/getSessionGrant", { sessionId })
      .then((res) => {
        const prev = grantStore.getSnapshot();
        grantStore.set({ grants: { ...prev.grants, [res.sessionId]: res } });
      })
      .catch(() => {
        loadedSessions.delete(sessionId);
      });
  };

  const toggleGrant = async (sessionId: SessionId, next: boolean): Promise<void> => {
    try {
      const res = await host.request("computerUse/setSessionGrant", { sessionId, granted: next });
      // Invalidate other cached session grants so inherited child sessions re-query accurately.
      loadedSessions.clear();
      loadedSessions.add(res.sessionId);
      grantStore.set({ grants: { [res.sessionId]: res } });
      toast(res.granted ? i18n.t("computer-use.toggle.enabledToast") : i18n.t("computer-use.toggle.disabledToast"));
    } catch (error) {
      if (host.connection.getSnapshot().state !== "connected") return;
      toast.error(i18n.t("computer-use.toggle.failedToast", { message: errText(error) }));
    }
  };

  const refreshDoctor = async (): Promise<void> => {
    if (host.connection.getSnapshot().state !== "connected") return;
    doctorStore.set({ ...doctorStore.getSnapshot(), loading: true, error: null });
    try {
      const report = await host.request("computerUse/doctor", {});
      doctorStore.set({ ...doctorStore.getSnapshot(), loading: false, checked: true, error: null, report });
    } catch (error) {
      doctorStore.set({
        ...doctorStore.getSnapshot(),
        loading: false,
        checked: true,
        error: errText(error),
      });
    }
  };

  const installBinary = async (): Promise<void> => {
    doctorStore.set({ ...doctorStore.getSnapshot(), installing: true });
    try {
      const res = await host.request("computerUse/installBinary", {});
      toast.success(i18n.t("computer-use.settings.installSuccessToast", { version: res.version }));
      await refreshDoctor();
    } catch (error) {
      if (host.connection.getSnapshot().state !== "connected") return;
      toast.error(i18n.t("computer-use.settings.installFailedToast", { message: errText(error) }));
    } finally {
      doctorStore.set({ ...doctorStore.getSnapshot(), installing: false });
    }
  };

  const saveBinaryPath = async (value: string): Promise<void> => {
    try {
      await settings.set("computer-use.binaryPath", value);
      toast.success(i18n.t("computer-use.settings.pathSavedToast"));
      await refreshDoctor();
    } catch (error) {
      if (host.connection.getSnapshot().state !== "connected") return;
      toast.error(i18n.t("computer-use.settings.pathSaveFailedToast", { message: errText(error) }));
    }
  };

  ctx.effect(() =>
    host.onNotification("computerUse/grantChanged", (grant) => {
      // Clear other sessions so child sessions inheriting from this parent re-fetch on focus.
      loadedSessions.clear();
      loadedSessions.add(grant.sessionId);
      grantStore.set({ grants: { [grant.sessionId]: grant } });
    }),
  );

  ctx.effect(() =>
    host.onConnected(() => {
      loadedSessions.clear();
      grantStore.set({ grants: {} });
      doctorStore.set({ ...doctorStore.getSnapshot(), checked: false, error: null });
    }),
  );

  const ensureDoctorLoaded = (): void => {
    const snap = doctorStore.getSnapshot();
    if (!snap.checked && !snap.loading) {
      void refreshDoctor();
    }
  };

  slots.register(
    {
      name: "composer.controls",
      id: "computer-use",
      order: 35,
      inject: (): ComputerUseToggleInjected => ({
        sources: { connection: host.connection, grants: grantStore, doctor: doctorStore },
        onEnsureLoaded: ensureGrantLoaded,
        onEnsureDoctorLoaded: ensureDoctorLoaded,
        onToggleGrant: toggleGrant,
      }),
    },
    ComputerUseToggle,
  );

  slots.register(
    {
      name: "settings.page",
      key: "computer-use",
      order: 68,
      meta: {
        title: "computer-use.settings.title",
        icon: "Monitor",
        keywords: "computer-use.settings.keywords",
      },
      inject: (): ComputerUseSettingsInjected => ({
        sources: { connection: host.connection, doctor: doctorStore, binaryPath: binaryPathSource },
        onRefreshDoctor: refreshDoctor,
        onInstallBinary: installBinary,
        onSaveBinaryPath: saveBinaryPath,
      }),
    },
    ComputerUseSettingsPage,
  );
}
