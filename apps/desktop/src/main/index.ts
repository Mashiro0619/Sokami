// The main process entry: the start-up steps, the one window, and the exit flow.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  type MessagePortMain,
  nativeTheme,
  net,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  utilityProcess,
} from "electron";
import type { IpcEvents, Theme } from "../shared/ipc.ts";
import { DataDirNotAbsoluteError, type DataPaths, resolveDataPaths } from "./data-root.ts";
import { createHostSupervisor } from "./host-process.ts";
import { registerIpc } from "./ipc.ts";
import { type MainLog, openMainLog } from "./log.ts";
import { readProfilePatch } from "./profile-patch.ts";
import { APP_ORIGIN, APP_URL, installSecurity, originOf, registerAppScheme } from "./security.ts";
import { text } from "./strings.ts";
import { applyBounds, createWindowStateKeeper, menuTemplate, windowOptions } from "./window.ts";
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
function prepare(): { paths: DataPaths; log: MainLog } | undefined {
  // 1. The data root.
  let paths: DataPaths;
  try {
    paths = resolveDataPaths(process.env, app.getPath("appData"));
  } catch (error) {
    if (!(error instanceof DataDirNotAbsoluteError)) throw error;
    fatal(text("error.dataDirNotAbsolute", { value: error.value }));
    return undefined;
  }
  try {
    mkdirSync(paths.root, { recursive: true });
  } catch (error) {
    fatal(text("error.dataDirUnusable", { path: paths.root, reason: reasonOf(error) }));
    return undefined;
  }

  // 2. Electron's own data moves under the root. Before the lock: the lock is per userData directory.
  app.setPath("userData", paths.electron);
  app.setPath("sessionData", paths.electron);

  // 3. One instance per data root.
  if (!app.requestSingleInstanceLock()) {
    app.exit(0);
    return undefined;
  }

  // 4. The page's scheme.
  registerAppScheme(protocol);

  // 5. The log.
  let log: MainLog;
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

async function run(paths: DataPaths, log: MainLog): Promise<void> {
  let window: BrowserWindow | undefined;
  /** Set once the exit flow has begun. */
  let exiting: Promise<void> | undefined;
  let exited = false;
  let relaunch = false;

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
  const origins = [pageUrl === APP_URL ? APP_ORIGIN : originOf(pageUrl)];
  installSecurity({
    app,
    protocol,
    session: session.defaultSession,
    rendererRoot: join(import.meta.dirname, "../renderer"),
    origins,
    fetchFile: (path) => net.fetch(pathToFileURL(path).toString()),
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(packaged)));

  function send<C extends keyof IpcEvents>(channel: C, payload: IpcEvents[C]): void {
    if (window === undefined || window.isDestroyed() || window.webContents.isDestroyed()) return;
    window.webContents.send(channel, payload);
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
    start: {
      appVersion: app.getVersion(),
      paths: { data: paths.data, credentials: paths.credentials, logs: paths.logs },
      patch: patch.ok ? (patch.patch.host ?? {}) : {},
      consoleLog: !packaged,
    },
    ...(patch.ok ? {} : { patchFailure: patch.failure }),
    log,
    onStatus: (status) => send("sokami:host:status-changed", status),
  });

  registerIpc({
    ipcMain,
    dialog,
    shell,
    nativeTheme,
    log,
    origins,
    windowOf: (sender) => BrowserWindow.fromWebContents(sender),
    desktopPatch: patch.ok ? (patch.patch.desktop ?? {}) : undefined,
    patchReadable: patch.ok,
    host,
    rememberTheme: (resolved) => windowState.rememberTheme(resolved),
    paths: { data: paths.data, logs: paths.logs },
  });

  // The exit flow is one path, whatever started it: closing the window, Alt+F4, or a failure.
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (exited) return;
    event.preventDefault();
    // A quit that did not start with closing the window leaves it open: hide it, so the page's reaction to the
    // Host going away is never seen. It is closed, and its state saved, by the quit that follows.
    if (window !== undefined && !window.isDestroyed()) window.hide();
    exiting ??= host.quit().then(() => {
      exited = true;
      log.info("main", "main exiting");
      log.close();
      if (relaunch) app.relaunch();
      app.quit();
    });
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
      icon: join(import.meta.dirname, "../../build/icon.ico"),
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
  created.on("maximize", () => send("sokami:window:maximized-changed", true));
  created.on("unmaximize", () => send("sokami:window:maximized-changed", false));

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
  created.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit") return;
    log.error("window", "renderer process gone", { reason: details.reason, exitCode: details.exitCode });
    if (created.isDestroyed() || exiting !== undefined) return;
    void dialog
      .showMessageBox(created, {
        type: "error",
        message: text("renderer.gone"),
        buttons: [text("renderer.reload"), text("renderer.quit")],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      .then((choice) => {
        // The Host is untouched either way; a reloaded page asks for a new GUI connection.
        if (choice.response === 0 && !created.isDestroyed()) created.webContents.reload();
        else app.quit();
      });
  });

  created.loadURL(pageUrl).catch((error: unknown) => failLoad(reasonOf(error)));
}

const prepared = prepare();
if (prepared !== undefined) void run(prepared.paths, prepared.log);
