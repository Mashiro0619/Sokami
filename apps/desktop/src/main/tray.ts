// Windows system tray controller & localized close-behavior / quit confirmation helpers.

import type { CloseBehavior, TrayPrefs, UpdateState } from "@sokami/desktop-native/bridge";
import type { HostActivitySummary } from "@sokami/host-platform/protocol";
import { Menu, type MenuItemConstructorOptions, Notification, nativeImage, Tray } from "electron";
import { getMainLocale, text } from "./strings.ts";

export interface TrayActivityCounts {
  readonly total: number;
  readonly runningTurns: number;
  readonly backgroundJobs: number;
  readonly runningTerminals: number;
  readonly pluginInstalls: number;
  readonly downloadingUpdate: boolean;
}

export function computeActivityCounts(activity: HostActivitySummary, downloadingUpdate: boolean): TrayActivityCounts {
  const total =
    activity.runningTurns +
    activity.backgroundJobs +
    activity.runningTerminals +
    activity.pluginInstalls +
    (downloadingUpdate ? 1 : 0);
  return {
    total,
    runningTurns: activity.runningTurns,
    backgroundJobs: activity.backgroundJobs,
    runningTerminals: activity.runningTerminals,
    pluginInstalls: activity.pluginInstalls,
    downloadingUpdate,
  };
}

export function formatActivitySummaryText(counts: TrayActivityCounts): string {
  const parts: string[] = [];
  if (counts.runningTurns > 0) parts.push(text("quitConfirm.detailTurns", { count: String(counts.runningTurns) }));
  if (counts.backgroundJobs > 0) parts.push(text("quitConfirm.detailJobs", { count: String(counts.backgroundJobs) }));
  if (counts.runningTerminals > 0) {
    parts.push(text("quitConfirm.detailTerminals", { count: String(counts.runningTerminals) }));
  }
  if (counts.pluginInstalls > 0) {
    parts.push(text("quitConfirm.detailInstalls", { count: String(counts.pluginInstalls) }));
  }
  if (counts.downloadingUpdate) parts.push(text("quitConfirm.detailDownload"));
  return parts.join(" · ");
}

export interface TrayControllerOptions {
  readonly resolveIconPath: () => string;
  readonly initialPrefs: TrayPrefs;
  readonly hasShownFirstHideNotice: () => boolean;
  readonly markFirstHideNoticeShown: () => void;
  readonly getActivity: () => TrayActivityCounts;
  readonly getUpdateState: () => UpdateState;
  readonly onOpenWindow: () => void;
  readonly onNewWindow: () => void;
  readonly onCheckUpdate: () => void;
  readonly onInstallUpdate: (revision: number) => void;
  readonly onRequestQuit: () => void;
  readonly onShowFirstHideNotice?: (title: string, body: string) => boolean;
  readonly logWarn?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface TrayController {
  getPrefs(): TrayPrefs;
  setPrefs(patch: Partial<TrayPrefs>): TrayPrefs;
  /** Returns `true` when visibility transitioned safely (`false` if a tray icon could not be created when hiding). */
  setHiddenInTray(hidden: boolean): boolean;
  notifyFirstHideIfNeeded(): void;
  refresh(): void;
  shouldHideOnLastWindowClose(behavior?: CloseBehavior): boolean;
  dispose(): void;
}

export function createTrayController(options: TrayControllerOptions): TrayController {
  let prefs: TrayPrefs = { ...options.initialPrefs };
  let hiddenInTray = false;
  let tray: Tray | null = null;
  let activeNotice: Notification | null = null;
  let lastIconPath = "";
  let lastRenderDigest = "";
  let disposed = false;

  const ensureCreated = (): boolean => {
    if (disposed) return false;
    if (tray !== null && !tray.isDestroyed()) return true;
    const iconPath = options.resolveIconPath();
    try {
      const icon = nativeImage.createFromPath(iconPath);
      if (icon.isEmpty()) {
        options.logWarn?.("system tray icon is empty or missing", { iconPath });
        return false;
      }
      tray = new Tray(icon);
      lastIconPath = iconPath;
      lastRenderDigest = "";
      tray.on("click", () => options.onOpenWindow());
      tray.on("double-click", () => options.onOpenWindow());
      return true;
    } catch (error) {
      options.logWarn?.("failed to create system tray icon", { iconPath, error });
      tray = null;
      return false;
    }
  };

  const destroyIcon = (): void => {
    lastIconPath = "";
    lastRenderDigest = "";
    if (tray === null) return;
    try {
      if (!tray.isDestroyed()) tray.destroy();
    } catch {
      // Ignore shutdown races.
    }
    tray = null;
  };

  const syncIcon = (): boolean => {
    if (disposed) {
      destroyIcon();
      return false;
    }
    const visible = prefs.alwaysShow || hiddenInTray;
    if (!visible) {
      destroyIcon();
      return true;
    }
    if (!ensureCreated() || tray === null || tray.isDestroyed()) return false;

    const nextIconPath = options.resolveIconPath();
    if (nextIconPath !== lastIconPath) {
      try {
        const nextIcon = nativeImage.createFromPath(nextIconPath);
        if (nextIcon.isEmpty()) {
          options.logWarn?.("system tray icon variant is empty or missing", { iconPath: nextIconPath });
        } else {
          tray.setImage(nextIcon);
          lastIconPath = nextIconPath;
        }
      } catch (error) {
        options.logWarn?.("failed to update system tray icon", { iconPath: nextIconPath, error });
      }
    }

    const counts = options.getActivity();
    const update = options.getUpdateState();
    const updateKey =
      update.status === "ready"
        ? `ready:${update.version}:${update.revision}`
        : update.status === "unsupported" || update.status === "checking" || update.status === "downloading"
          ? "disabled"
          : "enabled";
    const digest = `${getMainLocale()}|${counts.total}|${updateKey}`;
    if (digest === lastRenderDigest) return true;
    lastRenderDigest = digest;

    const tooltip =
      counts.total > 0 ? text("tray.tooltipBusy", { count: String(counts.total) }) : text("tray.tooltipIdle");
    tray.setToolTip(tooltip);

    const statusLabel =
      counts.total > 0 ? text("tray.statusBusy", { count: String(counts.total) }) : text("tray.statusIdle");
    const updateItem: MenuItemConstructorOptions =
      update.status === "ready"
        ? {
            label: text("tray.restartToUpdate", { version: update.version }),
            click: () => options.onInstallUpdate(update.revision),
          }
        : {
            label: text("tray.checkUpdate"),
            enabled: update.status !== "unsupported" && update.status !== "checking" && update.status !== "downloading",
            click: () => options.onCheckUpdate(),
          };

    const template: MenuItemConstructorOptions[] = [
      { label: statusLabel, enabled: false },
      { type: "separator" },
      { label: text("tray.open"), click: () => options.onOpenWindow() },
      { label: text("tray.newWindow"), click: () => options.onNewWindow() },
      updateItem,
      { type: "separator" },
      { label: text("tray.quit"), click: () => options.onRequestQuit() },
    ];
    tray.setContextMenu(Menu.buildFromTemplate(template));
    return true;
  };

  syncIcon();

  return {
    getPrefs: () => prefs,
    setPrefs(patch) {
      prefs = {
        closeBehavior: patch.closeBehavior ?? prefs.closeBehavior,
        alwaysShow: patch.alwaysShow ?? prefs.alwaysShow,
      };
      syncIcon();
      return prefs;
    },
    setHiddenInTray(hidden) {
      if (!hidden) {
        hiddenInTray = false;
        syncIcon();
        return true;
      }
      hiddenInTray = true;
      const ok = syncIcon();
      if (!ok) hiddenInTray = false;
      return ok;
    },
    notifyFirstHideIfNeeded() {
      if (disposed || options.hasShownFirstHideNotice()) return;
      try {
        const counts = options.getActivity();
        const title = text("tray.firstHideTitle");
        const body =
          counts.total > 0
            ? text("tray.firstHideBodyBusy", { count: String(counts.total) })
            : text("tray.firstHideBodyIdle");
        if (options.onShowFirstHideNotice !== undefined) {
          if (options.onShowFirstHideNotice(title, body)) {
            options.markFirstHideNoticeShown();
          }
          return;
        }
        if (!Notification.isSupported()) return;
        const notice = new Notification({ title, body });
        const release = (): void => {
          if (activeNotice === notice) activeNotice = null;
        };
        notice.on("click", () => {
          release();
          options.onOpenWindow();
        });
        notice.on("close", release);
        notice.on("failed", release);
        activeNotice?.close();
        activeNotice = notice;
        notice.show();
        options.markFirstHideNoticeShown();
      } catch {
        // Ignore notification errors in headless/CI desktops.
      }
    },
    refresh() {
      syncIcon();
    },
    shouldHideOnLastWindowClose(behavior) {
      const mode = behavior ?? prefs.closeBehavior;
      if (mode === "tray") return true;
      if (mode === "quit") return false;
      return options.getActivity().total > 0;
    },
    dispose() {
      disposed = true;
      try {
        activeNotice?.close();
      } catch {
        // Ignore shutdown races.
      }
      activeNotice = null;
      destroyIcon();
    },
  };
}
