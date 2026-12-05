// The main process entry: the start-up steps, the one window, and the exit flow.

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
import type { ChangeHomeOptions, IpcEvents, RelaunchOptions, Theme } from "../shared/ipc.ts";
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
  completePendingLocalState,
  type DataPaths,
  HomeDirNotAbsoluteError,
  resolveDataPaths,
  runtimeDirForHome,
} from "./data-root.ts";
import { createExternalIdeController } from "./external-ide.ts";
import { listSystemFonts } from "./fonts.ts";
import {
  HOME_CHANGE_CONFIRM_BUTTON,
  homeChangeConfirmOptions,
  inspectTargetHome,
  migrateHomeDirectory,
  switchHomeDirectory,
} from "./home-migration.ts";
import { createHostSupervisor } from "./host-process.ts";
import { registerIpc } from "./ipc.ts";
import { type ManagedMainLog, openMainLog } from "./log.ts";
import { createNotificationController } from "./notifications.ts";
import { readProfilePatch } from "./profile-patch.ts";
import {
  APP_ORIGIN,
  APP_URL,
  createArtifactStageStore,
  installSecurity,
  originOf,
  registerAppScheme,
} from "./security.ts";
import { text } from "./strings.ts";
import {
  applyBounds,
  buildContextMenuTemplate,
  createWindowStateKeeper,
  menuTemplate,
  resolveRelaunchOptions,
  windowOptions,
} from "./window.ts";
import { fitBounds, readWindowState, type WindowState } from "./window-state.ts";

const packaged = app.isPackaged;

/** Reports a failure of the synchronous start-up steps and ends the process. */
function fatal(message: string): void {
  dialog.showErrorBox(text("error.title"), message);
  app.exit(1);
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Steps 1 to 5: everything that has to happen before the app is ready. Returns nothing when the app is ending. */
function prepare(): { paths: DataPaths; log: ManagedMainLog } | undefined {
  // 1. The home root (`SOKAMI_HOME` > `bootstrap.json` > `~/.sokami`) and separated Electron runtime path.
  let paths: DataPaths;
  let pendingLocalStateFrom: string | undefined;
  try {
    const resolved = resolveDataPaths({
      env: process.env,
      homeDir: app.getPath("home"),
      appData: app.getPath("appData"),
    });
    paths = resolved.paths;
    pendingLocalStateFrom = resolved.pendingLocalStateFrom;
  } catch (error) {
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

  // 3. One instance per data root.
  if (!app.requestSingleInstanceLock()) {
    app.exit(0);
    return undefined;
  }

  // Finalize any pending `Local State` handoff under the single-instance lock, before `app.whenReady()` initializes `os_crypt`.
  try {
    completePendingLocalState(paths, pendingLocalStateFrom);
  } catch (error) {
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
    fatal(text("error.dataDirUnusable", { path: paths.logs, reason: reasonOf(error) }));
    return undefined;
  }
  log.info("main", "main starting", { appVersion: app.getVersion(), dataRoot: paths.root, packaged });

  const crashed = (error: unknown): void => {
    log.error("main", "main uncaught exception", { error });
    dialog.showErrorBox(text("error.title"), text("error.mainCrashed"));
    // The Host is not asked to finish: it ends with this process, and the next start repairs what was left open.
    app.exit(1);
  };
  process.on("uncaughtException", crashed);
  process.on("unhandledRejection", crashed);

  return { paths, log };
}

async function run(paths: DataPaths, log: ManagedMainLog): Promise<void> {
  let window: BrowserWindow | undefined;
  /** Set once the exit flow has begun. */
  let exiting: Promise<void> | undefined;
  let exited = false;
  let relaunch = false;
  let migrationCommitted = false;
  let relaunchSafeMode: boolean | undefined;
  let stableTimer: ReturnType<typeof setTimeout> | undefined;
  let bootStableReceived = false;
  let runtimeCrashed = false;

  app.on("second-instance", () => {
    if (exiting !== undefined) {
      // The user opened the app again while the Host is still finishing: start once more after the exit.
      relaunch = true;
      return;
    }
    if (window === undefined || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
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
  let hostNotifyBrowserEvent: ((event: string, payload: unknown) => void) | undefined;
  const browser = createBrowserManager({
    log,
    onEvent: (event, payload) => {
      hostNotifyBrowserEvent?.(event, payload);
    },
  });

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

  function send<C extends keyof IpcEvents>(channel: C, payload: IpcEvents[C]): void {
    if (window === undefined || window.isDestroyed() || window.webContents.isDestroyed()) return;
    window.webContents.send(channel, payload);
  }

  const bundledExtensionsCandidate = packaged
    ? join(process.resourcesPath, "extensions")
    : resolve(import.meta.dirname, "../../../../extensions");
  const bundledExtensions = existsSync(bundledExtensionsCandidate) ? bundledExtensionsCandidate : undefined;

  let changingHomeBusy = false;
  function cancelStableTimer(): void {
    clearTimeout(stableTimer);
    stableTimer = undefined;
  }

  function triggerRelaunch(options?: RelaunchOptions): void {
    if (changingHomeBusy && !migrationCommitted) return;
    relaunch = true;
    if (options?.safeMode !== undefined) {
      relaunchSafeMode = options.safeMode;
    }
    setImmediate(() => app.quit());
  }

  const host = createHostSupervisor<MessagePortMain>({
    fork: () =>
      utilityProcess.fork(join(import.meta.dirname, "host.js"), [], {
        serviceName: "sokami-host",
        // Unpackaged, the Host's readable log lines go straight to this process's standard output.
        stdio: packaged ? ["ignore", "ignore", "pipe"] : ["ignore", "inherit", "pipe"],
      }),
    createChannel: () => new MessageChannelMain(),
    crypto: safeStorage,
    onBrowserCall: (action, params, signal) => browser.handleCall(action, params, signal),
    start: {
      appVersion: app.getVersion(),
      paths: {
        root: paths.root,
        data: paths.data,
        credentials: paths.credentials,
        logs: paths.logs,
        plugins: paths.plugins,
        ...(bundledExtensions !== undefined ? { bundledExtensions } : {}),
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
        cancelStableTimer();
        if (exiting === undefined && !changingHomeBusy && status.code !== 0) {
          runtimeCrashed = true;
        }
      }
      send("sokami:host:status-changed", status);
    },
    onBootStable: () => {
      cancelStableTimer();
      if (liveDisablePlugins || runtimeCrashed) return;
      bootStableReceived = true;
      stableTimer = setTimeout(() => {
        stableTimer = undefined;
        if (!liveDisablePlugins && !runtimeCrashed) {
          clearBootGuard(guardPath, undefined, logBootGuardError);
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
    if (changingHomeBusy) throw new Error("sokami.home_change.busy");
    if (paths.source === "env") {
      throw new Error("sokami.home_change.env_controlled");
    }
    const inspection = inspectTargetHome(paths.root, change.target);
    if (!inspection.ok) throw new Error(`sokami.home_change.invalid_target:${inspection.reason}`);
    if (change.mode === "migrate" && inspection.state !== "empty") {
      throw new Error("sokami.home_change.target_not_empty");
    }

    changingHomeBusy = true;
    try {
      const removeOld = change.mode === "migrate" && change.removeOld === true;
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

      const task = (async (): Promise<void> => {
        windowState.stop();
        try {
          await host.stop();
          if (change.mode === "migrate") {
            log.info("storage", "migrating home directory", { target: inspection.target });
            log.pause();
            await migrateHomeDirectory({
              sourceHome: paths.root,
              targetHome: inspection.target,
              sourceElectron: paths.electron,
              targetElectron: runtimeDirForHome(paths.runtimeRoot, inspection.target),
              bootstrapPath: paths.bootstrap,
            });
          } else {
            switchHomeDirectory({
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
        relaunch = true;
        if (removeOld) {
          try {
            rmSync(paths.root, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup: the new home is already committed, so a locked file in the old folder must not abort relaunch.
          }
        }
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
      if (!migrationCommitted) changingHomeBusy = false;
    }
  }

  const externalIde = createExternalIdeController(log);
  const notifications = createNotificationController({
    getWindow: () => window,
    onClicked: (event) => send("sokami:notification:clicked", event),
    factory: {
      isSupported: () => Notification.isSupported(),
      create: (opts) => new Notification(opts),
    },
  });

  registerIpc({
    ipcMain,
    dialog,
    shell,
    nativeTheme,
    notifications,
    browser,
    isIsolatedBrowserSession: (target) => browser.isIsolatedSession(target),
    stageArtifact: (request) => artifacts.stage(request),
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
    rememberTheme: (resolved) => windowState.rememberTheme(resolved),
    listFonts: () => listSystemFonts(log),
    ide: externalIde,
    paths: { root: paths.root, data: paths.data, logs: paths.logs, plugins: paths.plugins, source: paths.source },
    storage: {
      inspectTarget: (target) => inspectTargetHome(paths.root, target),
      changeHome,
    },
  });

  // The exit flow is one path, whatever started it: closing the window, Alt+F4, or a failure.
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (exited) return;
    event.preventDefault();
    // A quit that did not start with closing the window leaves it open: hide it, so the page's reaction to the
    // Host going away is never seen. It is closed, and its state saved, by the quit that follows.
    if (window !== undefined && !window.isDestroyed()) window.hide();
    exiting ??= (async () => {
      cancelStableTimer();
      if (migratingTask !== undefined && !migrationCommitted) {
        await migratingTask.catch(() => {});
      }
      // Clear crash guard on healthy quick quit (so two fast restarts do not falsely trip crash_guard)
      // or when the user explicitly opts to restore external plugins (`safeMode: false`).
      if (relaunchSafeMode === false || (!liveDisablePlugins && bootStableReceived && !runtimeCrashed)) {
        clearBootGuard(guardPath, undefined, logBootGuardError);
      }
      await host.quit();
      browser.dispose();
      notifications.dispose();
      exited = true;
      if (!logClosed) {
        log.info("main", "main exiting");
        closeLogOnce();
      }
      if (relaunch) {
        app.relaunch(
          resolveRelaunchOptions(
            process.env,
            undefined,
            relaunchSafeMode === undefined ? undefined : { safeMode: relaunchSafeMode },
          ),
        );
      }
      app.quit();
    })();
  });

  // 9. The Host starts before the window and neither waits for the other.
  host.start();

  // 10. The window.
  const state = windowState.current();
  window = new BrowserWindow(
    windowOptions({
      bounds: state.bounds,
      theme: state.theme,
      appVersion: app.getVersion(),
      packaged,
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      ...(packaged ? {} : { icon: join(import.meta.dirname, "../../build/icon.ico") }),
      safeMode: bootDecision.disablePlugins,
      hasExternalPlugins: hasPlugins,
    }),
  );
  const created = window;
  applyBounds(created, state.bounds);
  created.setMenuBarVisibility(false);
  windowState.track(created);
  created.once("ready-to-show", () => {
    if (state.maximized) created.maximize();
    created.show();
  });
  created.on("focus", () => created.flashFrame(false));
  created.webContents.on("context-menu", (_event, params) => {
    const template = buildContextMenuTemplate(params);
    if (template !== null) {
      Menu.buildFromTemplate(template).popup({ window: created });
    }
  });

  let lastSystemTheme = systemTheme();
  nativeTheme.on("updated", () => {
    const next = systemTheme();
    if (next === lastSystemTheme) return;
    lastSystemTheme = next;
    send("sokami:theme:system-changed", next);
  });

  let loadFailed = false;
  const failLoad = (reason: string): void => {
    if (loadFailed || exiting !== undefined) return;
    loadFailed = true;
    log.error("window", "renderer load failed", { reason });
    dialog.showErrorBox(text("error.title"), text("error.rendererLoadFailed", { reason }));
    app.quit();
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
    log.warn("window", "renderer window unresponsive");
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
    log.error("window", "renderer process gone", { reason: details.reason, exitCode: details.exitCode });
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
        else app.quit();
      });
  });

  created.loadURL(pageUrl).catch((error: unknown) => failLoad(reasonOf(error)));
}

const prepared = prepare();
if (prepared !== undefined) void run(prepared.paths, prepared.log);
