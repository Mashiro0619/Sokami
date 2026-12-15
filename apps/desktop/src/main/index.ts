// The main process entry: start-up steps, multi-window orchestration, system tray, updater, and unified exit flow.

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireHomeLock, HomeLockBusyError, type HomeLockHandle } from "@sokami/app-host/home-lock";
import { createPluginCompiler } from "@sokami/app-host/plugin-compiler";
import { EMPTY_HOST_ACTIVITY, type HostActivitySummary } from "@sokami/host-platform/protocol";
import { buildElectronProxyConfig } from "@sokami/safe-net";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  type MessagePortMain,
  Notification,
  nativeTheme,
  net,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  utilityProcess,
} from "electron";
import type { AppLocale, ChangeHomeOptions, IpcEvents, RelaunchOptions, Theme } from "../shared/ipc.ts";
import {
  BOOT_GUARD_FILENAME,
  BOOT_STABLE_GRACE_MS,
  beginGuardedBoot,
  clearBootGuard,
  hasEnabledExternalPlugins,
} from "./boot-guard.ts";
import { createBrowserManager } from "./browser-manager.ts";
import {
  BootstrapInvalidError,
  checkTestProfilePath,
  completePendingLocalState,
  type DataPaths,
  HomeDirNotAbsoluteError,
  resolveDataPaths,
  runtimeDirForHome,
  TestProfileError,
} from "./data-root.ts";
import { createExternalIdeController } from "./external-ide.ts";
import { listSystemFonts } from "./fonts.ts";
import {
  containsInstallation,
  finishHomeMigration,
  HOME_CHANGE_CONFIRM_BUTTON,
  HomeTransferWarning,
  homeChangeConfirmOptions,
  inspectTargetHome,
  migrateHomeDirectory,
  overlapsInstallation,
  switchHomeDirectory,
} from "./home-migration.ts";
import { registerHome, removableHome } from "./home-ownership.ts";
import { createHostSupervisor } from "./host-process.ts";
import { registerIpc } from "./ipc.ts";
import { type ManagedMainLog, openMainLog } from "./log.ts";
import { createNotificationController, type NotificationController } from "./notifications.ts";
import { readProfilePatch } from "./profile-patch.ts";
import {
  APP_ORIGIN,
  APP_URL,
  createArtifactStageStore,
  installSecurity,
  originOf,
  registerAppScheme,
} from "./security.ts";
import { getMainLocale, setMainLocale, text } from "./strings.ts";
import { computeActivityCounts, createTrayController, formatActivitySummaryText, type TrayController } from "./tray.ts";
import { readWindowsTaskbarTheme, resolveTrayIconPath, resolveTrayIconPaths, WM_SETTINGCHANGE } from "./tray-theme.ts";
import {
  createUpdateController,
  detectInstallMode,
  semverGt,
  verifyFileSha512,
  verifyWindowsAuthenticode,
} from "./updater.ts";
import { createWindowsToastFactory } from "./win-toast.ts";
import {
  applyBounds,
  buildContextMenuTemplate,
  createWindowStateKeeper,
  menuTemplate,
  resolveRelaunchOptions,
  windowOptions,
} from "./window.ts";
import { cascadeBounds, fitBounds, readWindowState, type WindowState } from "./window-state.ts";
import { DocumentCloseCoordinator } from "./working-copies.ts";

declare const __SOKAMI_UPDATE_FEED_URL__: string | undefined;
declare const __SOKAMI_RELEASE_PAGE_URL__: string | undefined;
declare const __SOKAMI_UPDATE_PUBLIC_KEY__: string | undefined;
declare const __SOKAMI_UPDATE_REQUIRE_AUTHENTICODE__: string | undefined;
declare const __SOKAMI_UPDATE_PUBLISHER_THUMBPRINTS__: string | undefined;

const packaged = app.isPackaged;
const MAX_OPEN_WINDOWS = 16;

function readBuildDefine(value: () => string | undefined): string | undefined {
  try {
    const raw = value()?.trim();
    return raw !== undefined && raw !== "" ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** Reports a failure of the synchronous start-up steps and ends the process. */
function fatal(message: string): void {
  dialog.showErrorBox(text("error.title"), message);
  app.exit(1);
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Steps 1 to 5: everything that has to happen before the app is ready. Returns nothing when the app is ending. */
function prepare(): { paths: DataPaths; log: ManagedMainLog; homeLock: HomeLockHandle } | undefined {
  // Initialize early boot locale from OS locale so fatal startup dialogs match the user's language.
  try {
    const sysLocale = app.getLocale().toLowerCase();
    setMainLocale(sysLocale.startsWith("zh") ? "zh-CN" : "en-US");
  } catch {
    // Fallback to default locale if OS locale cannot be queried before ready.
  }
  // 1. The home root (`SOKAMI_HOME` > `bootstrap.json` > `~/.sokami`) and separated Electron runtime path.
  let paths: DataPaths;
  let pendingLocalStateFrom: string | undefined;
  try {
    const resolved = resolveDataPaths({
      env: process.env,
      homeDir: app.getPath("home"),
      // Windows uses LocalAppData. The roaming known folder can be unavailable on a redirected profile.
      get appData() {
        return app.getPath("appData");
      },
    });
    paths = resolved.paths;
    pendingLocalStateFrom = resolved.pendingLocalStateFrom;
  } catch (error) {
    if (error instanceof TestProfileError) {
      fatal(text("error.testProfile"));
      return undefined;
    }
    if (error instanceof HomeDirNotAbsoluteError) {
      fatal(text("error.homeNotAbsolute", { value: error.value }));
      return undefined;
    }
    if (error instanceof BootstrapInvalidError) {
      fatal(text("error.bootstrapInvalid", { path: error.path, reason: error.reason }));
      return undefined;
    }
    throw error;
  }
  try {
    mkdirSync(paths.root, { recursive: true });
    mkdirSync(paths.electron, { recursive: true });
  } catch (error) {
    fatal(text("error.dataDirUnusable", { path: paths.root, reason: reasonOf(error) }));
    return undefined;
  }

  // 2. Electron's own data lives in %LOCALAPPDATA%\Sokami\runtime\<hash>, keeping ~/.sokami clean.
  // Must happen before the lock: the single-instance lock is per userData directory.
  app.setPath("userData", paths.electron);
  app.setPath("sessionData", paths.electron);

  // 3. One instance per data root (Electron single-instance lock + shared Desktop/Headless `.sokami.lock`, F-P1-79).
  if (!app.requestSingleInstanceLock()) {
    app.exit(0);
    return undefined;
  }

  let homeLock: HomeLockHandle;
  try {
    homeLock = acquireHomeLock(paths.root, "desktop");
  } catch (error) {
    if (error instanceof HomeLockBusyError) {
      fatal(error.message);
      return undefined;
    }
    fatal(text("error.dataDirUnusable", { path: paths.root, reason: reasonOf(error) }));
    return undefined;
  }

  // Finalize any pending `Local State` handoff under the single-instance lock, before `app.whenReady()` initializes `os_crypt`.
  try {
    completePendingLocalState(paths, pendingLocalStateFrom);
    registerHome(paths.root, paths.electron);
  } catch (error) {
    homeLock.release();
    fatal(text("error.dataDirUnusable", { path: paths.electron, reason: reasonOf(error) }));
    return undefined;
  }

  // 4. The page's scheme & Windows AppUserModelId (required for native Windows 10/11 toasts).
  registerAppScheme(protocol);
  if (process.platform === "win32") {
    app.setAppUserModelId("com.mashiro.sokami");
  }

  // 5. The log.
  let log: ManagedMainLog;
  try {
    mkdirSync(paths.logs, { recursive: true });
    log = openMainLog(
      packaged
        ? { directory: paths.logs }
        : { directory: paths.logs, writeConsole: (line) => process.stdout.write(line) },
    );
  } catch (error) {
    homeLock.release();
    fatal(text("error.dataDirUnusable", { path: paths.logs, reason: reasonOf(error) }));
    return undefined;
  }
  log.info("main", "main starting", { appVersion: app.getVersion(), dataRoot: paths.root, packaged });

  const crashed = (error: unknown): void => {
    log.error("main", "main uncaught exception", { error });
    homeLock.release();
    dialog.showErrorBox(text("error.title"), text("error.mainCrashed"));
    // The Host is not asked to finish: it ends with this process, and the next start repairs what was left open.
    app.exit(1);
  };
  process.on("uncaughtException", crashed);
  process.on("unhandledRejection", crashed);

  return { paths, log, homeLock };
}

async function run(paths: DataPaths, log: ManagedMainLog, homeLock: HomeLockHandle): Promise<void> {
  const windows = new Map<number, BrowserWindow>();
  const hiddenByTray = new Set<number>();
  const pendingShow = new Set<number>();
  let trackedWindowId: number | undefined;
  let untrackWindow: (() => void) | undefined;
  let lastFocusedWindowId: number | undefined;
  let cascadeCount = 0;
  let hiddenInTray = false;
  let forceQuitting = false;
  let quitDialogOpen = false;
  /** Set once the exit flow has begun. */
  let exiting: Promise<void> | undefined;
  let exited = false;
  let relaunch = false;
  let pendingInstaller: { readonly path: string; readonly sha512: string } | undefined;
  let migrationCommitted = false;
  let relaunchSafeMode: boolean | undefined;
  let stableTimer: ReturnType<typeof setTimeout> | undefined;
  let bootStableReceived = false;
  let runtimeCrashed = false;
  let currentHostActivity: HostActivitySummary = EMPTY_HOST_ACTIVITY;

  function activeWindow(): BrowserWindow | undefined {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused !== null && !focused.isDestroyed() && windows.has(focused.id)) return focused;
    if (lastFocusedWindowId !== undefined) {
      const remembered = windows.get(lastFocusedWindowId);
      if (remembered !== undefined && !remembered.isDestroyed()) return remembered;
    }
    for (const candidate of windows.values()) {
      if (!candidate.isDestroyed()) return candidate;
    }
    return undefined;
  }

  const documents = new DocumentCloseCoordinator({
    send: (id, request) => {
      const win = windows.get(id);
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) throw new Error("Window closed");
      win.webContents.send("sokami:documents:close", request);
    },
    choose: async (paths, id) => {
      const owner = id === undefined ? activeWindow() : windows.get(id);
      const options: Electron.MessageBoxOptions = {
        type: "warning",
        title: text("documents.title"),
        message: text("documents.message", { count: String(paths.length) }),
        detail: paths.join("\n"),
        buttons: [text("documents.save"), text("documents.discard"), text("quitConfirm.cancel")],
        defaultId: 2,
        cancelId: 2,
        noLink: true,
      };
      const choice = owner?.isVisible()
        ? await dialog.showMessageBox(owner, options)
        : await dialog.showMessageBox(options);
      return choice.response === 0 ? "save" : choice.response === 1 ? "discard" : "cancel";
    },
    failed: (error) => {
      log.warn("window", "unsaved documents stopped close", { error });
      dialog.showErrorBox(text("documents.title"), text("documents.failed"));
    },
  });
  let checkingQuit = false;

  function countActiveWindowsExcluding(excludeId: number): number {
    let count = 0;
    for (const [id, win] of windows) {
      if (id !== excludeId && !win.isDestroyed() && (win.isVisible() || pendingShow.has(id))) count += 1;
    }
    return count;
  }

  function hasAnyLiveVisibleOrPendingWindow(): boolean {
    for (const [id, win] of windows) {
      if (!win.isDestroyed() && (win.isVisible() || pendingShow.has(id))) return true;
    }
    return false;
  }

  function ensureWindowTracked(candidate?: BrowserWindow, opts?: { readonly sampleInitial?: boolean }): void {
    if (trackedWindowId !== undefined) {
      const current = windows.get(trackedWindowId);
      if (current !== undefined && !current.isDestroyed()) return;
      untrackWindow?.();
      untrackWindow = undefined;
      trackedWindowId = undefined;
    }
    const target =
      candidate !== undefined && !candidate.isDestroyed()
        ? candidate
        : [...windows.values()].find((w) => !w.isDestroyed());
    if (target === undefined) return;
    trackedWindowId = target.id;
    untrackWindow = windowState.track(target, opts);
  }

  function broadcast<C extends keyof IpcEvents>(channel: C, payload: IpcEvents[C]): void {
    for (const win of windows.values()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(channel, payload);
      }
    }
  }

  let onRestorePrimary: (() => void) | undefined;
  app.on("second-instance", () => {
    if (exiting !== undefined) {
      // The user opened the app again while the Host is still finishing: start once more after the exit.
      relaunch = true;
      return;
    }
    onRestorePrimary?.();
  });

  // 6.
  await app.whenReady();

  // 7. The user patch and the saved window state, each read exactly once.
  const patch = readProfilePatch(paths.profilePatch);
  if (!patch.ok) {
    log.error("main", "profile patch invalid", { path: paths.profilePatch, message: patch.failure.message });
  }
  const systemTheme = (): Theme => (nativeTheme.shouldUseDarkColors ? "dark" : "light");
  const saved = readWindowState(paths.windowState);
  if (saved.kind === "invalid") log.warn("window", "window state invalid", { issues: saved.issues });
  const workAreas = screen.getAllDisplays().map((display) => display.workArea);
  const primary = screen.getPrimaryDisplay().workArea;
  const initial: WindowState =
    saved.kind === "ok"
      ? { ...saved.state, bounds: fitBounds(saved.state.bounds, workAreas, primary) }
      : { bounds: fitBounds(undefined, workAreas, primary), maximized: false, theme: systemTheme() };
  const windowState = createWindowStateKeeper({ path: paths.windowState, initial, log });

  const systemDefaultLocale: AppLocale = app.getLocale().toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
  const initialLocale: AppLocale = initial.locale ?? systemDefaultLocale;
  setMainLocale(initialLocale);

  const appVersion = app.getVersion();
  const prevVersion = initial.lastLaunchedVersion;
  const updatesDir = join(paths.electron, "updates");
  if (prevVersion !== undefined && semverGt(appVersion, prevVersion)) {
    log.info("main", "application upgraded", { from: prevVersion, to: appVersion });
    // Prune staged installers left behind by a completed upgrade.
    if (existsSync(updatesDir)) {
      try {
        for (const entry of readdirSync(updatesDir)) {
          if (entry.endsWith(".exe") || entry.endsWith(".tmp")) {
            rmSync(join(updatesDir, entry), { force: true });
          }
        }
      } catch {
        // Best-effort cleanup.
      }
    }
  } else if (existsSync(updatesDir)) {
    // Always clean orphan `.tmp` files from interrupted prior downloads.
    try {
      for (const entry of readdirSync(updatesDir)) {
        if (entry.endsWith(".tmp")) rmSync(join(updatesDir, entry), { force: true });
      }
    } catch {
      // Best-effort cleanup.
    }
  }
  if (prevVersion !== appVersion) {
    windowState.updateMeta({ lastLaunchedVersion: appVersion });
  }

  // 8. Security handlers, the menu, the preload interface.
  // A packaged app never reads the dev server address: it only loads the page it was shipped with.
  const devUrl = packaged ? undefined : process.env.ELECTRON_RENDERER_URL;
  const pageUrl = devUrl === undefined || devUrl === "" ? APP_URL : devUrl;
  const rawDevOrigin = pageUrl === APP_URL ? undefined : new URL(pageUrl).origin;
  const devOrigin = rawDevOrigin !== undefined && rawDevOrigin !== "null" ? rawDevOrigin : undefined;
  const origins = [pageUrl === APP_URL ? APP_ORIGIN : originOf(pageUrl)];
  const guardPath = join(paths.electron, BOOT_GUARD_FILENAME);
  const logBootGuardError = (error: unknown): void => {
    log.warn("main", "failed to update boot-guard.json", { path: guardPath, error });
  };
  const hasPlugins = hasEnabledExternalPlugins(paths.plugins);
  const bootDecision = beginGuardedBoot(guardPath, {
    argv: process.argv,
    hasPlugins,
    onError: logBootGuardError,
  });
  let liveDisablePlugins = bootDecision.disablePlugins;
  if (bootDecision.disablePlugins) {
    log.warn("main", "safe mode enabled (external plugins disabled)", {
      reason: bootDecision.safeModeReason ?? "cli",
    });
  }
  const artifacts = createArtifactStageStore();
  const installMode = detectInstallMode({
    packaged,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
    env: process.env,
  });
  const installation = packaged && process.platform === "win32" ? dirname(process.execPath) : undefined;
  // Existing installations may already have an unsafe home. Keep the app usable so it can migrate out.
  const unsafeInstallHome = () => installation !== undefined && overlapsInstallation(paths.root, installation);
  const canRemoveOldHome = () =>
    !containsInstallation(paths.root, installation) && Boolean(removableHome(paths.root, paths.electron));
  let hostNotifyBrowserEvent: ((event: string, payload: unknown) => void) | undefined;
  const browser = createBrowserManager({
    log,
    installMode,
    downloadRoot: join(paths.data, "tmp", "browser-downloads"),
    onEvent: (event, payload) => {
      hostNotifyBrowserEvent?.(event, payload);
    },
    onProxyChanged: (proxy) => {
      void session.defaultSession.setProxy(buildElectronProxyConfig(proxy)).catch((err: unknown) => {
        log.warn("main", "failed to sync global proxy to defaultSession", { error: err });
      });
    },
  });

  app.on("child-process-gone", (_event, details) => {
    log.warn("main", "chromium child process gone", {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      name: details.name,
      serviceName: details.serviceName,
    });
  });

  if (process.platform === "win32" && (installMode === "portable" || installMode === "zip")) {
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? process.env.windir ?? "C:\\Windows";
    const icaclsPath = join(systemRoot, "System32", "icacls.exe");
    const appDir = dirname(process.execPath);
    execFile(icaclsPath, [appDir], { timeout: 3_000, windowsHide: true }, (err, stdout) => {
      if (err !== null) {
        log.info("main", "could not inspect application folder permissions", { installMode, appDir, error: err });
        return;
      }
      const out = String(stdout ?? "");
      const hasRestrictedPackagesAce =
        out.includes("S-1-15-2-2") ||
        /ALL RESTRICTED APPLICATION PACKAGES/iu.test(out) ||
        out.includes("所有受限制的应用程序包");
      if (!hasRestrictedPackagesAce) {
        log.info("main", "no explicit AppContainer permission was identified in the application folder listing", {
          installMode,
          appDir,
          hint: "Check renderer startup before diagnosing an ACL failure. Folder listings alone cannot determine effective permissions.",
        });
      }
    });
  }

  installSecurity({
    app,
    protocol,
    session: session.defaultSession,
    rendererRoot: join(import.meta.dirname, "../renderer"),
    artifacts,
    pluginsDir: paths.plugins,
    ...(devOrigin !== undefined ? { devOrigin } : {}),
    isSafeMode: () => liveDisablePlugins,
    isIsolatedBrowserSession: (target) => browser.isIsolatedSession(target),
    origins,
    fetchFile: (path) => net.fetch(pathToFileURL(path).toString()),
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(packaged)));

  const bundledExtensionsCandidate = packaged
    ? join(process.resourcesPath, "extensions")
    : resolve(import.meta.dirname, "../../../../extensions");
  const bundledExtensions = existsSync(bundledExtensionsCandidate) ? bundledExtensionsCandidate : undefined;
  const webRoot = packaged
    ? join(process.resourcesPath, "web")
    : resolve(import.meta.dirname, "../../../../apps/web/dist");

  let homeDialogOpen = false;
  let changingHomeBusy = false;
  function cancelStableTimer(): void {
    clearTimeout(stableTimer);
    stableTimer = undefined;
  }

  function triggerRelaunch(options?: RelaunchOptions): void {
    if (changingHomeBusy && !migrationCommitted) return;
    forceQuitting = true;
    relaunch = true;
    if (options?.safeMode !== undefined) {
      relaunchSafeMode = options.safeMode;
    }
    setImmediate(() => app.quit());
  }

  const feedUrl = readBuildDefine(() => __SOKAMI_UPDATE_FEED_URL__);
  const releasePageUrl = readBuildDefine(() => __SOKAMI_RELEASE_PAGE_URL__);
  const updatePublicKey = readBuildDefine(() => __SOKAMI_UPDATE_PUBLIC_KEY__);
  const requireAuthenticode = /^(?:1|true)$/i.test(readBuildDefine(() => __SOKAMI_UPDATE_REQUIRE_AUTHENTICODE__) ?? "");
  const publisherThumbprintsRaw = readBuildDefine(() => __SOKAMI_UPDATE_PUBLISHER_THUMBPRINTS__);
  const allowedPublisherThumbprints =
    publisherThumbprintsRaw !== undefined
      ? publisherThumbprintsRaw
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "")
      : undefined;
  // Declare before `createUpdateController` so callbacks never hit a TDZ ReferenceError.
  let trayRef: TrayController | undefined;
  let notificationsRef: NotificationController | undefined;
  const update = createUpdateController({
    currentVersion: appVersion,
    installMode,
    ...(feedUrl !== undefined ? { feedUrl } : {}),
    ...(releasePageUrl !== undefined ? { releasePageUrl } : {}),
    installBlocked: unsafeInstallHome(),
    ...(updatePublicKey !== undefined ? { ed25519PublicKeyPem: updatePublicKey } : {}),
    ...(requireAuthenticode ? { requireAuthenticode: true } : {}),
    ...(allowedPublisherThumbprints !== undefined && allowedPublisherThumbprints.length > 0
      ? { allowedPublisherThumbprints }
      : {}),
    downloadDir: updatesDir,
    fetchFn: (input, init) => net.fetch(input instanceof URL ? input.href : input, init),
    autoCheck: feedUrl !== undefined && packaged,
    onLaunchInstaller: async (installerPath, sha512) => {
      if (exiting !== undefined || forceQuitting || changingHomeBusy || checkingQuit) return;
      if (unsafeInstallHome()) throw new Error(text("update.homeOverlap"));
      if (documents.needsCheck()) {
        checkingQuit = true;
        let allowed = false;
        try {
          allowed = await documents.prepare();
        } finally {
          checkingQuit = false;
        }
        if (!allowed) return;
        if (exiting !== undefined || forceQuitting || changingHomeBusy) return;
      }
      pendingInstaller = { path: installerPath, sha512 };
      forceQuitting = true;
      setImmediate(() => app.quit());
    },
    onStateChanged: (next) => {
      broadcast("sokami:update:state-changed", next);
      trayRef?.refresh();
    },
    logWarn: (message, fields) => log.warn("updater", message, fields),
  });

  const currentActivityCounts = () => computeActivityCounts(currentHostActivity, update.isDownloading());

  const iconFile = process.platform === "win32" ? "icon.ico" : "icon.png";
  const iconPath = packaged
    ? join(process.resourcesPath, iconFile)
    : join(import.meta.dirname, "../../build", iconFile);
  const trayIconPaths = resolveTrayIconPaths(packaged, process.resourcesPath, import.meta.dirname);

  let createAppWindowRef: ((options?: { readonly secondary?: boolean }) => BrowserWindow | undefined) | undefined;

  function syncTrayHiddenState(): void {
    for (const id of [...hiddenByTray]) {
      const win = windows.get(id);
      if (win === undefined || win.isDestroyed()) hiddenByTray.delete(id);
    }
    hiddenInTray = hiddenByTray.size > 0;
    tray.setHiddenInTray(hiddenInTray);
  }

  function restoreOrCreateWindow(): void {
    // Restore every window previously hidden to the tray so none remain orphaned and invisible.
    for (const id of [...hiddenByTray]) {
      hiddenByTray.delete(id);
      const win = windows.get(id);
      if (win === undefined || win.isDestroyed()) continue;
      if (win.isMinimized()) win.restore();
      win.show();
    }
    syncTrayHiddenState();
    const target = activeWindow();
    if (target !== undefined) {
      if (target.isMinimized()) target.restore();
      if (!target.isVisible()) target.show();
      target.focus();
      return;
    }
    createAppWindowRef?.({ secondary: false });
  }

  const TRAY_SNAPSHOT_TIMEOUT_MS = 600;
  function captureAndHideWindow(win: BrowserWindow): void {
    const snap = browser.setViewport(win, { tabId: null, visible: false, captureSnapshot: true }).catch(() => {});
    const deadline = new Promise<void>((resolveTimer) => {
      const timer = setTimeout(resolveTimer, TRAY_SNAPSHOT_TIMEOUT_MS);
      timer.unref?.();
    });
    void Promise.race([snap, deadline]).finally(() => {
      if (!win.isDestroyed() && hiddenByTray.has(win.id) && exiting === undefined) {
        win.hide();
      }
    });
  }

  function hideWindowToTray(win: BrowserWindow): boolean {
    if (!tray.setHiddenInTray(true)) {
      log.warn("tray", "refusing to hide window because tray icon is unavailable");
      return false;
    }
    hiddenInTray = true;
    hiddenByTray.add(win.id);
    pendingShow.delete(win.id);
    // Capture a pre-hide snapshot (bounded at 600ms) before hiding the HWND so remote `browser_screenshot` has a live frame.
    captureAndHideWindow(win);
    tray.notifyFirstHideIfNeeded();
    return true;
  }

  function hideAllToTray(): boolean {
    if (!tray.setHiddenInTray(true)) {
      log.warn("tray", "refusing to hide windows because tray icon is unavailable");
      return false;
    }
    hiddenInTray = true;
    for (const win of windows.values()) {
      if (!win.isDestroyed() && (win.isVisible() || pendingShow.has(win.id))) {
        hiddenByTray.add(win.id);
        pendingShow.delete(win.id);
        captureAndHideWindow(win);
      }
    }
    tray.notifyFirstHideIfNeeded();
    return true;
  }

  async function requestQuit(parentWindow?: BrowserWindow): Promise<void> {
    if (exiting !== undefined || forceQuitting || changingHomeBusy) return;
    const counts = currentActivityCounts();
    if (counts.total <= 0) {
      forceQuitting = true;
      app.quit();
      return;
    }
    if (quitDialogOpen) return;
    quitDialogOpen = true;
    try {
      const summary = formatActivitySummaryText(counts);
      const boxOptions: Electron.MessageBoxOptions = {
        type: "warning",
        title: text("quitConfirm.title"),
        message: text("quitConfirm.message", { count: String(counts.total) }),
        detail: text("quitConfirm.detail", { summary }),
        buttons: [text("quitConfirm.quit"), text("quitConfirm.hideToTray"), text("quitConfirm.cancel")],
        defaultId: 2,
        cancelId: 2,
        noLink: true,
      };
      const parent = parentWindow !== undefined && !parentWindow.isDestroyed() ? parentWindow : activeWindow();
      const visibleParent = parent?.isVisible() ? parent : undefined;
      const choice =
        visibleParent !== undefined
          ? await dialog.showMessageBox(visibleParent, boxOptions)
          : await dialog.showMessageBox(boxOptions);
      if (exiting !== undefined || forceQuitting || changingHomeBusy) return;
      if (choice.response === 0) {
        forceQuitting = true;
        app.quit();
      } else if (choice.response === 1) {
        hideAllToTray();
      }
    } finally {
      quitDialogOpen = false;
    }
  }

  const tray = createTrayController({
    resolveIconPath: () => resolveTrayIconPath(trayIconPaths, readWindowsTaskbarTheme(nativeTheme.shouldUseDarkColors)),
    initialPrefs: {
      closeBehavior: initial.closeBehavior ?? "when_busy",
      alwaysShow: initial.trayAlwaysShow ?? false,
    },
    hasShownFirstHideNotice: () => windowState.current().trayNoticeShown === true,
    markFirstHideNoticeShown: () => {
      windowState.updateMeta({ trayNoticeShown: true });
    },
    getActivity: currentActivityCounts,
    getUpdateState: () => update.getState(),
    onOpenWindow: () => restoreOrCreateWindow(),
    onNewWindow: () => {
      if (exiting !== undefined || forceQuitting || changingHomeBusy) return;
      if (windows.size >= MAX_OPEN_WINDOWS) {
        restoreOrCreateWindow();
        return;
      }
      const created = createAppWindowRef?.({ secondary: windows.size > 0 });
      if (created !== undefined) {
        // Keep tray icon alive while any older window remains hidden in `hiddenByTray` (P2-17).
        syncTrayHiddenState();
      }
    },
    onCheckUpdate: () => {
      void update.check(true);
    },
    onInstallUpdate: (rev) => {
      if (exiting !== undefined || forceQuitting || changingHomeBusy || quitDialogOpen) return;
      quitDialogOpen = true;
      void (async () => {
        try {
          const counts = currentActivityCounts();
          if (counts.total > 0) {
            const summary = formatActivitySummaryText(counts);
            const choice = await dialog.showMessageBox({
              type: "warning",
              title: text("quitConfirm.title"),
              message: text("quitConfirm.message", { count: String(counts.total) }),
              detail: text("quitConfirm.detail", { summary }),
              buttons: [text("quitConfirm.quit"), text("quitConfirm.cancel")],
              defaultId: 1,
              cancelId: 1,
              noLink: true,
            });
            if (choice.response !== 0) return;
          }
          if (exiting !== undefined || forceQuitting || changingHomeBusy) return;
          await update.install(rev);
        } finally {
          quitDialogOpen = false;
        }
      })().catch((error: unknown) => log.warn("updater", "tray install failed", { error }));
    },
    onRequestQuit: () => {
      void requestQuit();
    },
    onShowFirstHideNotice: (title, body) => notificationsRef?.show({ tag: "tray:first-hide", title, body }) ?? false,
    logWarn: (message, fields) => log.warn("tray", message, fields),
  });
  trayRef = tray;
  onRestorePrimary = restoreOrCreateWindow;

  let transferCheck: Promise<void> | undefined;
  const host = createHostSupervisor<MessagePortMain>({
    fork: () =>
      utilityProcess.fork(join(import.meta.dirname, "host.js"), [], {
        serviceName: "sokami-host",
        // Unpackaged, the Host's readable log lines go straight to this process's standard output.
        stdio: packaged ? ["ignore", "ignore", "pipe"] : ["ignore", "inherit", "pipe"],
      }),
    createChannel: () => new MessageChannelMain(),
    crypto: safeStorage,
    compilePlugin: createPluginCompiler((env) => {
      const child = utilityProcess.fork(join(import.meta.dirname, "plugin-compiler.js"), [], {
        env,
        serviceName: "sokami-plugin-compiler",
        stdio: "ignore",
      });
      return { child, send: (message) => child.postMessage(message) };
    }),
    onBrowserCall: (action, params, signal) => browser.handleCall(action, params, signal),
    onSelfIdentity: () => {
      const pids = new Set<number>([process.pid]);
      for (const metric of app.getAppMetrics()) {
        if (typeof metric.pid === "number" && metric.pid > 0) pids.add(metric.pid);
      }
      const hwnds: string[] = [];
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        try {
          const buf = win.getNativeWindowHandle();
          if (buf.byteLength >= 8) {
            hwnds.push(`0x${buf.readBigUInt64LE(0).toString(16)}`);
          } else if (buf.byteLength >= 4) {
            hwnds.push(`0x${buf.readUInt32LE(0).toString(16)}`);
          }
        } catch {
          // Ignore platform handle read failures.
        }
      }
      return { pids: [...pids], hwnds };
    },
    forceKillPid: (pid) => {
      if (process.platform === "win32") {
        const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? process.env.windir ?? "C:\\Windows";
        const taskkill = join(systemRoot, "System32", "taskkill.exe");
        return new Promise<void>((resolveKill) => {
          execFile(taskkill, ["/PID", String(pid), "/T", "/F"], { timeout: 5_000, windowsHide: true }, () => {
            resolveKill();
          });
        });
      }
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already exited.
      }
      return undefined;
    },
    start: {
      appVersion,
      paths: {
        root: paths.root,
        data: paths.data,
        credentials: paths.credentials,
        logs: paths.logs,
        plugins: paths.plugins,
        ...(bundledExtensions !== undefined ? { bundledExtensions } : {}),
        webRoot,
      },
      patch: patch.ok ? (patch.patch.host ?? {}) : {},
      consoleLog: !packaged,
      ...(bootDecision.disablePlugins ? { disablePlugins: true } : {}),
      ...(bootDecision.safeModeReason !== undefined ? { safeModeReason: bootDecision.safeModeReason } : {}),
    },
    ...(patch.ok ? {} : { patchFailure: patch.failure }),
    log,
    onStatus: (status) => {
      if (status.state === "exited") {
        currentHostActivity = EMPTY_HOST_ACTIVITY;
        tray.refresh();
        cancelStableTimer();
        if (exiting === undefined && !changingHomeBusy && status.code !== 0) {
          runtimeCrashed = true;
        }
      }
      broadcast("sokami:host:status-changed", status);
    },
    onActivityChanged: (summary) => {
      currentHostActivity = summary;
      tray.refresh();
    },
    onBootStable: () => {
      cancelStableTimer();
      if (liveDisablePlugins || runtimeCrashed) return;
      bootStableReceived = true;
      stableTimer = setTimeout(() => {
        stableTimer = undefined;
        if (!liveDisablePlugins && !runtimeCrashed) {
          clearBootGuard(guardPath, undefined, logBootGuardError);
          if (patch.ok)
            transferCheck ??= finishHomeMigration(
              paths,
              async (bytes) => {
                const { result } = await safeStorage.decryptStringAsync(bytes);
                if (!result) throw new Error("Credential verification failed");
              },
              installation,
            ).catch((error) => {
              log.warn("storage", "could not verify the data transfer or clean its source", { error });
              dialog.showErrorBox(
                text("homeChange.failedTitle"),
                error instanceof HomeTransferWarning ? error.detail : text("homeChange.verifyFailed"),
              );
            });
        }
      }, BOOT_STABLE_GRACE_MS);
    },
  });
  hostNotifyBrowserEvent = (event, payload) => host.notifyBrowserEvent(event, payload);

  let migratingTask: Promise<void> | undefined;
  let logClosed = false;
  function closeLogOnce(): void {
    if (logClosed) return;
    logClosed = true;
    log.close();
  }

  async function changeHome(change: ChangeHomeOptions, parentWindow: BrowserWindow): Promise<boolean> {
    if (homeDialogOpen || changingHomeBusy) throw new Error("sokami.home_change.busy");
    if (paths.source === "env") {
      throw new Error("sokami.home_change.env_controlled");
    }
    checkTestProfilePath(process.env.SOKAMI_TEST_ROOT, change.target);
    const inspection = inspectTargetHome(paths.root, change.target, process.platform, installation);
    if (!inspection.ok) throw new Error(`sokami.home_change.invalid_target:${inspection.reason}`);
    if (change.mode === "migrate" && inspection.state !== "empty") {
      throw new Error("sokami.home_change.target_not_empty");
    }

    // Hold `homeDialogOpen` (not `changingHomeBusy`) while waiting for confirmation so renderer Host connects keep working (P1-19).
    homeDialogOpen = true;
    try {
      const removeOld = change.mode === "migrate" && change.removeOld === true;
      if (removeOld && !canRemoveOldHome()) throw new Error("sokami.home_change.verify_failed:ownership");
      const choice = await dialog.showMessageBox(
        parentWindow,
        homeChangeConfirmOptions({
          sourceHome: paths.root,
          targetHome: inspection.target,
          mode: change.mode,
          removeOld,
        }),
      );
      if (choice.response !== HOME_CHANGE_CONFIRM_BUTTON) {
        return false;
      }
      if (changingHomeBusy || exiting !== undefined || forceQuitting) {
        throw new Error("sokami.home_change.busy");
      }
      changingHomeBusy = true;
      try {
        await transferCheck;
        if (!(await documents.prepare())) return false;
        for (const win of windows.values()) if (!win.isDestroyed()) win.setEnabled(false);
        const task = (async (): Promise<void> => {
          windowState.stop();
          try {
            await host.stop();
            checkTestProfilePath(process.env.SOKAMI_TEST_ROOT, inspection.target);
            if (change.mode === "migrate") {
              log.info("storage", "migrating home directory", { target: inspection.target });
              log.pause();
              await migrateHomeDirectory({
                installation,
                removeOld,
                sourceHome: paths.root,
                targetHome: inspection.target,
                sourceElectron: paths.electron,
                targetElectron: runtimeDirForHome(paths.runtimeRoot, inspection.target),
                bootstrapPath: paths.bootstrap,
              });
            } else {
              switchHomeDirectory({
                installation,
                sourceHome: paths.root,
                targetHome: inspection.target,
                bootstrapPath: paths.bootstrap,
              });
              log.info("storage", "home directory switched, relaunching", { target: inspection.target });
              log.pause();
            }
            closeLogOnce();
          } catch (error) {
            windowState.resume();
            try {
              if (!logClosed) {
                log.reopen();
                if (error instanceof HomeTransferWarning)
                  dialog.showErrorBox(text("homeChange.failedTitle"), error.detail);
                log.error("storage", "home directory change failed", {
                  mode: change.mode,
                  target: change.target,
                  error,
                });
              }
            } catch {
              // Never let failure-path logging block Host recovery restart.
            }
            await host.restart().catch(() => {});
            throw error;
          }

          // Committed: bootstrap.json now points to the new home. Prevent further writes into the old home and relaunch.
          migrationCommitted = true;
          forceQuitting = true;
          relaunch = true;
          setImmediate(() => app.quit());
        })();

        migratingTask = task;
        try {
          await task;
        } finally {
          if (!migrationCommitted) migratingTask = undefined;
        }
        return true;
      } finally {
        if (!migrationCommitted) {
          changingHomeBusy = false;
          for (const win of windows.values()) if (!win.isDestroyed()) win.setEnabled(true);
        }
      }
    } finally {
      homeDialogOpen = false;
    }
  }

  const externalIde = createExternalIdeController(log);
  const windowsToastFactory =
    process.platform === "win32"
      ? createWindowsToastFactory({
          appUserModelId: "com.mashiro.sokami",
          logWarn: (message, fields) => log.warn("notifications", message, fields),
        })
      : null;
  const notifications = createNotificationController({
    getWindow: () => activeWindow(),
    onClicked: (event) => {
      restoreOrCreateWindow();
      const target = activeWindow();
      if (target !== undefined && !target.webContents.isDestroyed()) {
        target.webContents.send("sokami:notification:clicked", event);
      }
    },
    factory: windowsToastFactory ?? {
      isSupported: () => Notification.isSupported(),
      create: ({ title, body, silent }) => new Notification({ title, body, silent }),
    },
  });
  notificationsRef = notifications;

  async function openChromiumLicenses(): Promise<void> {
    const candidates = [
      join(dirname(process.execPath), "LICENSES.chromium.html"),
      join(process.resourcesPath, "LICENSES.chromium.html"),
      resolve(dirname(process.execPath), "..", "..", "..", "LICENSES.chromium.html"),
    ];
    const target = candidates.find((p) => existsSync(p));
    if (target === undefined) {
      throw new Error("LICENSES.chromium.html not found alongside executable or resources directory");
    }
    const failure = await shell.openPath(target);
    if (failure !== "") throw new Error(failure);
  }

  registerIpc({
    documents,
    ipcMain,
    dialog,
    shell,
    nativeTheme,
    notifications,
    browser,
    isIsolatedBrowserSession: (target) => browser.isIsolatedSession(target),
    stageArtifact: (request) => artifacts.stage(request),
    releaseArtifact: (url) => artifacts.release(url),
    log,
    origins,
    windowOf: (sender) => BrowserWindow.fromWebContents(sender),
    desktopPatch: patch.ok ? (patch.patch.desktop ?? {}) : undefined,
    patchReadable: patch.ok,
    host: {
      status: () => host.status(),
      restart: async () => {
        if (changingHomeBusy) throw new Error("sokami.home_change.busy");
        await host.restart();
      },
      forceRestart: async (restartOptions) => {
        if (changingHomeBusy) throw new Error("sokami.home_change.busy");
        cancelStableTimer();
        bootStableReceived = false;
        if (restartOptions?.disablePlugins !== undefined) {
          liveDisablePlugins = restartOptions.disablePlugins;
        }
        await host.forceRestart(restartOptions);
      },
      connect: (deliver) => {
        if (changingHomeBusy) return;
        host.connect(deliver);
      },
    },
    relaunchApp: (relaunchOptions) => {
      if (changingHomeBusy) throw new Error("sokami.home_change.busy");
      triggerRelaunch(relaunchOptions);
    },
    openNewWindow: () => {
      if (exiting !== undefined || forceQuitting || changingHomeBusy) {
        throw new Error("cannot open a new window while shutting down or changing data directory");
      }
      if (windows.size >= MAX_OPEN_WINDOWS) {
        throw new Error(`maximum open window limit (${MAX_OPEN_WINDOWS}) reached`);
      }
      const created = createAppWindowRef?.({ secondary: windows.size > 0 });
      if (created !== undefined) {
        syncTrayHiddenState();
      }
    },
    setLocale: (locale) => {
      if (locale === getMainLocale() && windowState.current().locale === locale) return;
      setMainLocale(locale);
      tray.refresh();
      if (!windowState.updateMeta({ locale })) {
        throw new Error("window-state.json could not be written");
      }
    },
    openChromiumLicenses,
    getActivity: currentActivityCounts,
    tray: {
      getPrefs: () => tray.getPrefs(),
      setPrefs: (patchPrefs) => {
        const next = tray.setPrefs(patchPrefs);
        broadcast("sokami:tray:prefs-changed", next);
        if (
          !windowState.updateMeta({
            closeBehavior: next.closeBehavior,
            trayAlwaysShow: next.alwaysShow,
          })
        ) {
          throw new Error("window-state.json could not be written");
        }
        return next;
      },
    },
    update: {
      getState: () => update.getState(),
      check: () => update.check(true),
      download: (expectedRevision) => {
        if (changingHomeBusy) throw new Error("sokami.home_change.busy");
        return update.download(expectedRevision);
      },
      cancelDownload: () => update.cancelDownload(),
      install: (expectedRevision) => {
        if (changingHomeBusy) throw new Error("sokami.home_change.busy");
        return update.install(expectedRevision);
      },
    },
    rememberTheme: (resolved, baseColor) => windowState.rememberTheme(resolved, baseColor),
    listFonts: () => listSystemFonts(log),
    ide: externalIde,
    paths: { root: paths.root, data: paths.data, logs: paths.logs, plugins: paths.plugins, source: paths.source },
    storage: {
      inspectTarget: (target) => {
        const result = inspectTargetHome(paths.root, target, process.platform, installation);
        return result.ok ? { ...result, canRemoveOld: canRemoveOldHome() } : result;
      },
      changeHome,
    },
  });

  // The exit flow is one path, whatever started it: closing the last window, Alt+F4, tray Quit, or a failure.
  app.on("window-all-closed", () => {
    if (!hiddenInTray || forceQuitting) app.quit();
  });
  app.on("before-quit", (event) => {
    if (exited) return;
    event.preventDefault();
    if (checkingQuit || exiting !== undefined || (changingHomeBusy && !migrationCommitted)) return;
    forceQuitting = true;
    if (documents.needsCheck()) {
      checkingQuit = true;
      void documents.prepare().then((allow) => {
        checkingQuit = false;
        if (allow) app.quit();
        else {
          forceQuitting = false;
          pendingInstaller = undefined;
          relaunch = false;
          relaunchSafeMode = undefined;
        }
      });
      return;
    }
    tray.dispose();
    // Hide all open windows immediately so the page's reaction to the Host going away is never flashed.
    for (const win of windows.values()) {
      if (!win.isDestroyed()) win.hide();
    }
    exiting ??= (async () => {
      try {
        cancelStableTimer();
        await transferCheck;
        if (migratingTask !== undefined && !migrationCommitted) {
          await migratingTask.catch(() => {});
        }
        // Clear crash guard on healthy quick quit (so two fast restarts do not falsely trip crash_guard)
        // or when the user explicitly opts to restore external plugins (`safeMode: false`).
        if (relaunchSafeMode === false || (!liveDisablePlugins && bootStableReceived && !runtimeCrashed)) {
          clearBootGuard(guardPath, undefined, logBootGuardError);
        }
        // Abort any active update download and release isolated browser views BEFORE awaiting Host shutdown.
        update.dispose();
        try {
          browser.dispose();
        } catch (error) {
          if (!logClosed) log.warn("browser", "browser dispose failed during quit", { error });
        }
        let hostQuitFailed = false;
        await host.quit().catch((error: unknown) => {
          hostQuitFailed = true;
          if (!logClosed) log.warn("host", "host quit rejected during shutdown", { error });
        });
        homeLock.release();
        try {
          notifications.dispose();
        } catch {
          // Best-effort notification cleanup.
        }
        if (!hostQuitFailed && pendingInstaller !== undefined && existsSync(pendingInstaller.path)) {
          try {
            // Repeat both configured checks at the final handoff after Host shutdown.
            const trusted =
              !(requireAuthenticode || allowedPublisherThumbprints?.length) ||
              (
                await verifyWindowsAuthenticode(pendingInstaller.path, {
                  allowedPublisherThumbprints: allowedPublisherThumbprints ?? [],
                })
              ).trusted;
            const intact = trusted && (await verifyFileSha512(pendingInstaller.path, pendingInstaller.sha512));
            if (!intact) {
              if (!logClosed) {
                log.error("updater", "refusing to launch installer: verification failed at final handoff", {
                  path: pendingInstaller.path,
                });
              }
              try {
                rmSync(pendingInstaller.path, { force: true });
              } catch {
                // Best-effort cleanup of tampered binary.
              }
            } else {
              // Assisted NSIS installers (`oneClick: false`) require `--force-run` to relaunch after silent `/S` upgrade.
              const child = spawn(pendingInstaller.path, ["/S", "--updated", "--force-run"], {
                detached: true,
                stdio: "ignore",
              });
              child.on("error", (error) => {
                if (!logClosed) {
                  log.error("updater", "async error launching update installer", {
                    path: pendingInstaller?.path,
                    error,
                  });
                }
              });
              child.unref();
              if (!logClosed) {
                log.info("updater", "launched verified update installer", { path: pendingInstaller.path });
              }
            }
          } catch (error) {
            if (!logClosed) {
              log.error("updater", "failed to verify or launch update installer", {
                path: pendingInstaller.path,
                error,
              });
            }
          }
        } else if (relaunch) {
          app.relaunch(
            resolveRelaunchOptions(
              process.env,
              undefined,
              relaunchSafeMode === undefined ? undefined : { safeMode: relaunchSafeMode },
            ),
          );
        }
        if (!logClosed) {
          log.info("main", "main exiting");
        }
      } finally {
        homeLock.release();
        exited = true;
        closeLogOnce();
        app.quit();
      }
    })();
  });

  // 9. The Host starts before the first window and neither waits for the other.
  host.start();

  // 10. Multi-window factory (every window connects via its own MessagePort to the single shared Host).
  function createAppWindow(opts?: { readonly secondary?: boolean }): BrowserWindow | undefined {
    if (windows.size >= MAX_OPEN_WINDOWS) {
      log.warn("window", "refusing to open another window past limit", { limit: MAX_OPEN_WINDOWS });
      return undefined;
    }
    const isSecondary = opts?.secondary === true;
    const state = windowState.current();
    const liveWorkAreas = screen.getAllDisplays().map((display) => display.workArea);
    const livePrimary = screen.getPrimaryDisplay().workArea;
    // Anchor cascading on the saved primary bounds (not the newest window) to avoid quadratic diagonal drift.
    const bounds = isSecondary
      ? cascadeBounds(state.bounds, cascadeCount++, liveWorkAreas, livePrimary)
      : fitBounds(state.bounds, liveWorkAreas, livePrimary);

    const created = new BrowserWindow(
      windowOptions({
        bounds,
        theme: state.theme,
        ...(state.baseColor !== undefined ? { baseColor: state.baseColor } : {}),
        locale: state.locale ?? initialLocale,
        appVersion,
        packaged,
        preload: join(import.meta.dirname, "../preload/index.cjs"),
        ...(packaged ? {} : { icon: iconPath }),
        safeMode: liveDisablePlugins,
        hasExternalPlugins: hasEnabledExternalPlugins(paths.plugins),
      }),
    );
    const winId = created.id;
    windows.set(winId, created);
    pendingShow.add(winId);
    lastFocusedWindowId = winId;

    applyBounds(created, bounds);
    created.setMenuBarVisibility(false);
    if (process.platform === "win32") {
      // Refresh tray glyph contrast when the user changes Windows mode (`SystemUsesLightTheme`) independently of app mode.
      created.hookWindowMessage(WM_SETTINGCHANGE, () => {
        tray.refresh();
      });
    }
    ensureWindowTracked(created);
    created.once("ready-to-show", () => {
      pendingShow.delete(winId);
      if (created.isDestroyed() || exiting !== undefined || forceQuitting) return;
      // Only suppress showing if THIS window was explicitly hidden to tray (e.g. `hideAllToTray`), not when an older window is hidden.
      if (hiddenByTray.has(winId)) return;
      if (!isSecondary && state.maximized) created.maximize();
      created.show();
      created.focus();
    });
    created.on("show", () => {
      hiddenByTray.delete(winId);
      syncTrayHiddenState();
      // Prompt renderer ResizeObservers (e.g. built-in browser WebContentsView) to re-sync after tray restore.
      if (!created.isDestroyed() && !created.webContents.isDestroyed()) {
        void created.webContents.executeJavaScript("window.dispatchEvent(new Event('resize'))").catch(() => {});
      }
    });
    // BrowserWindow focus includes its native child views. Renderer DOM blur alone cannot distinguish them.
    const publishFocus = (focused: boolean) => {
      if (!created.isDestroyed() && !created.webContents.isDestroyed())
        created.webContents.send("sokami:window:focus-changed", focused);
    };
    created.on("blur", () => publishFocus(false));
    created.on("focus", () => {
      publishFocus(true);
      lastFocusedWindowId = winId;
      created.flashFrame(false);
    });
    created.on("close", (event) => {
      if ((changingHomeBusy && !migrationCommitted) || checkingQuit) {
        // Never allow closing a window to interrupt an active home-directory migration (P1-19).
        event.preventDefault();
        return;
      }
      if (exiting === undefined && forceQuitting) {
        event.preventDefault();
        return;
      }
      if (exiting !== undefined) {
        if (!created.isDestroyed()) {
          void browser.setViewport(created, { tabId: null, visible: false }).catch(() => {});
        }
        return;
      }
      if (countActiveWindowsExcluding(winId) > 0 || hiddenByTray.size > 0) {
        if (documents.needsCheck(winId)) {
          event.preventDefault();
          void documents.prepare(winId).then((allow) => {
            if (allow && !created.isDestroyed()) created.close();
          });
          return;
        }
        void browser.setViewport(created, { tabId: null, visible: false }).catch(() => {});
        return;
      }
      // Last visible window: honor tray close behavior (only if tray icon is actually available) & busy confirmation.
      if (tray.shouldHideOnLastWindowClose()) {
        event.preventDefault();
        if (hideWindowToTray(created)) return;
        // Tray icon unavailable: fall through to quit flow with busy check so the app never locks out.
        void requestQuit(created);
        return;
      }
      const counts = currentActivityCounts();
      if (counts.total > 0 || documents.needsCheck(winId)) {
        event.preventDefault();
        void requestQuit(created);
        return;
      }
      void browser.setViewport(created, { tabId: null, visible: false }).catch(() => {});
    });
    created.webContents.on("render-process-gone", () => documents.remove(winId));
    created.on("closed", () => {
      documents.remove(winId);
      windows.delete(winId);
      hiddenByTray.delete(winId);
      pendingShow.delete(winId);
      if (trackedWindowId === winId) {
        untrackWindow?.();
        untrackWindow = undefined;
        trackedWindowId = undefined;
        // Sample the surviving window's current bounds/maximized flag so closing it immediately persists accurately (P2-21).
        ensureWindowTracked(undefined, { sampleInitial: true });
      }
      if (lastFocusedWindowId === winId) {
        lastFocusedWindowId = windows.keys().next().value;
      }
      syncTrayHiddenState();
      // Exit only when neither visible/pending nor tray-hidden windows remain.
      if (!hiddenInTray && exiting === undefined && !hasAnyLiveVisibleOrPendingWindow()) {
        forceQuitting = true;
        app.quit();
      }
    });
    created.webContents.on("context-menu", (_event, params) => {
      const template = buildContextMenuTemplate(params);
      if (template !== null) {
        Menu.buildFromTemplate(template).popup({ window: created });
      }
    });

    let loadFailed = false;
    const failLoad = (reason: string): void => {
      if (loadFailed || exiting !== undefined) return;
      loadFailed = true;
      log.error("window", "renderer load failed", { reason, windowId: winId });
      dialog.showErrorBox(text("error.title"), text("error.rendererLoadFailed", { reason }));
      if (windows.size <= 1) app.quit();
      else if (!created.isDestroyed()) created.destroy();
    };
    created.webContents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
      // -3 is an aborted load: a reload or a navigation that replaced this one, not a failure.
      if (isMainFrame && code !== -3) failLoad(`${description} (${code})`);
    });
    created.webContents.on("preload-error", (_event, _path, error) => failLoad(`preload: ${error.message}`));

    let unresponsiveDialogOpen = false;
    created.on("unresponsive", () => {
      cancelStableTimer();
      runtimeCrashed = true;
      if (unresponsiveDialogOpen || created.isDestroyed() || exiting !== undefined) return;
      unresponsiveDialogOpen = true;
      log.warn("window", "renderer window unresponsive", { windowId: winId });
      const showSafeMode = !liveDisablePlugins && hasEnabledExternalPlugins(paths.plugins);
      const buttons = showSafeMode
        ? [text("renderer.wait"), text("renderer.restart"), text("renderer.restartSafeMode")]
        : [text("renderer.wait"), text("renderer.restart")];
      void dialog
        .showMessageBox(created, {
          type: "warning",
          message: text("renderer.unresponsive"),
          detail: text(showSafeMode ? "renderer.unresponsiveDetailSafeMode" : "renderer.unresponsiveDetail"),
          buttons,
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        })
        .then((choice) => {
          unresponsiveDialogOpen = false;
          if (choice.response === 1) triggerRelaunch();
          else if (showSafeMode && choice.response === 2) triggerRelaunch({ safeMode: true });
        })
        .catch(() => {
          unresponsiveDialogOpen = false;
        });
    });

    created.webContents.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit") return;
      cancelStableTimer();
      runtimeCrashed = true;
      log.error("window", "renderer process gone", {
        reason: details.reason,
        exitCode: details.exitCode,
        windowId: winId,
      });
      if (created.isDestroyed() || exiting !== undefined) return;
      const showSafeMode = !liveDisablePlugins && hasEnabledExternalPlugins(paths.plugins);
      const buttons = showSafeMode
        ? [text("renderer.reload"), text("renderer.restartSafeMode"), text("renderer.quit")]
        : [text("renderer.reload"), text("renderer.quit")];
      void dialog
        .showMessageBox(created, {
          type: "error",
          message: text("renderer.gone"),
          detail: text(showSafeMode ? "renderer.goneDetailSafeMode" : "renderer.goneDetail"),
          buttons,
          defaultId: 0,
          cancelId: buttons.length - 1,
          noLink: true,
        })
        .then((choice) => {
          if (choice.response === 0 && !created.isDestroyed()) created.webContents.reload();
          else if (showSafeMode && choice.response === 1) triggerRelaunch({ safeMode: true });
          else if (countActiveWindowsExcluding(winId) > 0 && !created.isDestroyed()) {
            created.destroy();
          } else {
            forceQuitting = true;
            app.quit();
          }
        })
        .catch(() => {
          // Ignore dialog dismissal errors during shutdown.
        });
    });

    created.loadURL(pageUrl).catch((error: unknown) => failLoad(reasonOf(error)));
    return created;
  }
  createAppWindowRef = createAppWindow;

  let lastSystemTheme = systemTheme();
  nativeTheme.on("updated", () => {
    tray.refresh();
    const next = systemTheme();
    if (next === lastSystemTheme) return;
    lastSystemTheme = next;
    broadcast("sokami:theme:system-changed", next);
  });

  createAppWindow({ secondary: false });
}

const prepared = prepare();
if (prepared !== undefined) void run(prepared.paths, prepared.log, prepared.homeLock);
