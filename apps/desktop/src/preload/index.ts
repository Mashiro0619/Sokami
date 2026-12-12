// The preload: builds window.sokami from ipcRenderer calls. Forwarding only, no checks and no decisions.

import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { SokamiBridge } from "../shared/bridge.ts";
import { BOOT_ARGUMENT, HOST_PORT_CHANNEL, type IpcEvents, type IpcInvoke } from "../shared/ipc.ts";

function invoke<C extends keyof IpcInvoke>(channel: C, ...args: IpcInvoke[C]["args"]): Promise<IpcInvoke[C]["result"]> {
  return ipcRenderer.invoke(channel, ...args);
}

/** Registers the one ipcRenderer listener of an event channel and returns the page's way to subscribe to it. */
function events<C extends keyof IpcEvents>(channel: C): (listener: (payload: IpcEvents[C]) => void) => () => void {
  const subscriptions = new Set<{ listener: (payload: IpcEvents[C]) => void }>();
  ipcRenderer.on(channel, (_event, payload: IpcEvents[C]) => {
    // The page's listeners get the payload only, never the IpcRendererEvent.
    for (const subscription of [...subscriptions]) subscription.listener(payload);
  });
  return (listener) => {
    const subscription = { listener };
    subscriptions.add(subscription);
    return () => {
      subscriptions.delete(subscription);
    };
  };
}

function argument(prefix: string): string {
  const found = process.argv.find((value) => value.startsWith(prefix));
  if (found === undefined) throw new Error(`window argument ${prefix} is missing`);
  return found.slice(prefix.length);
}

const theme = argument(BOOT_ARGUMENT.theme);
if (theme !== "light" && theme !== "dark")
  throw new Error(`window argument ${BOOT_ARGUMENT.theme} is not light or dark`);

const VALID_BASE_COLORS = new Set(["neutral", "stone", "zinc", "mauve", "olive", "mist", "taupe"] as const);
type BootBaseColor = "neutral" | "stone" | "zinc" | "mauve" | "olive" | "mist" | "taupe";

function isBootBaseColor(value: string | null | undefined): value is BootBaseColor {
  return value !== null && value !== undefined && VALID_BASE_COLORS.has(value as BootBaseColor);
}

const rawBaseColor = process.argv
  .find((value) => value.startsWith(BOOT_ARGUMENT.baseColor))
  ?.slice(BOOT_ARGUMENT.baseColor.length);
if (rawBaseColor !== undefined && !isBootBaseColor(rawBaseColor)) {
  throw new Error(`window argument ${BOOT_ARGUMENT.baseColor} is not a supported base color`);
}
let baseColor: BootBaseColor = rawBaseColor ?? "neutral";
try {
  const savedReloadBaseColor = sessionStorage.getItem("sokami:baseColor");
  if (isBootBaseColor(savedReloadBaseColor)) baseColor = savedReloadBaseColor;
} catch {
  // Ignore sessionStorage access errors in restricted contexts.
}

const rawLocale = process.argv
  .find((value) => value.startsWith(BOOT_ARGUMENT.locale))
  ?.slice(BOOT_ARGUMENT.locale.length);
if (rawLocale !== undefined && rawLocale !== "zh-CN" && rawLocale !== "en-US") {
  throw new Error(`window argument ${BOOT_ARGUMENT.locale} is not zh-CN or en-US`);
}
let locale: "zh-CN" | "en-US" = rawLocale ?? "zh-CN";
try {
  const savedReloadLocale = sessionStorage.getItem("sokami:locale");
  if (savedReloadLocale === "zh-CN" || savedReloadLocale === "en-US") locale = savedReloadLocale;
} catch {
  // Ignore sessionStorage access errors in restricted contexts.
}

// Apply the resolved boot theme, palette & locale as soon as `<html>` is inserted so the first paint matches saved preferences.
const applyBootTheme = (): boolean => {
  if (document.documentElement === null) return false;
  document.documentElement.classList.toggle("dark", theme === "dark");
  if (baseColor === "neutral") delete document.documentElement.dataset.baseColor;
  else document.documentElement.dataset.baseColor = baseColor;
  document.documentElement.lang = locale;
  return true;
};
if (!applyBootTheme()) {
  const observer = new MutationObserver(() => {
    if (applyBootTheme()) observer.disconnect();
  });
  observer.observe(document, { childList: true });
}

// The port of a GUI connection is passed on to the page untouched: not started, not listened to.
ipcRenderer.on(HOST_PORT_CHANNEL, (event) => {
  window.postMessage(HOST_PORT_CHANNEL, window.location.origin, event.ports);
});

const bridge: SokamiBridge = {
  boot: {
    appVersion: argument(BOOT_ARGUMENT.appVersion),
    theme,
    baseColor,
    locale,
    safeMode: process.argv.includes(BOOT_ARGUMENT.safeMode),
    hasExternalPlugins: process.argv.includes(BOOT_ARGUMENT.hasExternalPlugins),
  },
  profilePatch: () => invoke("sokami:profile-patch"),
  reportStartupFailure: (report) => invoke("sokami:startup-failure", report),
  forceRestartHost: (options) =>
    options === undefined ? invoke("sokami:host:force-restart") : invoke("sokami:host:force-restart", options),
  host: {
    connect: () => {
      // A rejection is already in the main process log as `ipc rejected`.
      invoke("sokami:host:connect").catch(() => {});
    },
    status: () => invoke("sokami:host:status"),
    onStatus: events("sokami:host:status-changed"),
    restart: () => invoke("sokami:host:restart"),
  },
  native: {
    window: {
      updateDirtyDocuments: (dirty) => invoke("sokami:documents:dirty", dirty),
      onDocumentClose: events("sokami:documents:close"),
      replyDocumentClose: (reply) => invoke("sokami:documents:reply", reply),
      prepareDocumentRemoval: (scope) => invoke("sokami:documents:remove", scope),
      isFocused: () => invoke("sokami:window:is-focused"),
      onFocusChange: events("sokami:window:focus-changed"),
      flashFrame: (flash) => invoke("sokami:window:flash-frame", flash),
      setTitleBarOverlay: (colors) => invoke("sokami:window:set-title-bar-overlay", colors),
      openNew: () => invoke("sokami:window:open-new"),
    },
    theme: {
      system: () => invoke("sokami:theme:system"),
      onSystemChange: events("sokami:theme:system-changed"),
      remember: (resolved, nextBaseColor) =>
        nextBaseColor === undefined
          ? invoke("sokami:theme:remember", resolved)
          : invoke("sokami:theme:remember", resolved, nextBaseColor),
    },
    fonts: {
      list: () => invoke("sokami:fonts:list"),
    },
    ide: {
      detect: (options) => (options === undefined ? invoke("sokami:ide:detect") : invoke("sokami:ide:detect", options)),
      open: (request) => invoke("sokami:ide:open", request),
    },
    dialog: {
      pickFolder: (options) => invoke("sokami:dialog:pick-folder", options),
      pickFiles: (options) => invoke("sokami:dialog:pick-files", options),
      saveTextFile: (options) => invoke("sokami:dialog:save-text-file", options),
      saveBinaryFile: (options) => invoke("sokami:dialog:save-binary-file", options),
    },
    browser: {
      setViewport: (request) => invoke("sokami:browser:set-viewport", request),
      focusView: (tabId) => invoke("sokami:browser:focus-view", tabId),
    },
    artifacts: {
      stage: (request) => invoke("sokami:artifact:stage", request),
      release: (url) => invoke("sokami:artifact:release", url),
    },
    notifications: {
      claim: (eventKey, visible, flash) => invoke("sokami:notification:claim", eventKey, visible, flash),
      show: (payload) => invoke("sokami:notification:show", payload),
      onClicked: events("sokami:notification:clicked"),
    },
    files: {
      getPathForFile: (file) => webUtils.getPathForFile(file),
    },
    shell: {
      openExternal: (url) => invoke("sokami:shell:open-external", url),
      showItemInFolder: (path) => invoke("sokami:shell:show-item-in-folder", path),
      openFolder: (which) => invoke("sokami:shell:open-folder", which),
    },
    tray: {
      getPrefs: () => invoke("sokami:tray:get-prefs"),
      setPrefs: (patch) => invoke("sokami:tray:set-prefs", patch),
      onPrefsChanged: events("sokami:tray:prefs-changed"),
    },
    update: {
      getState: () => invoke("sokami:update:get-state"),
      onStateChanged: events("sokami:update:state-changed"),
      check: () => invoke("sokami:update:check"),
      download: (expectedRevision) => invoke("sokami:update:download", expectedRevision),
      cancelDownload: () => invoke("sokami:update:cancel-download"),
      install: (expectedRevision) => invoke("sokami:update:install", expectedRevision),
    },
    app: {
      relaunch: (options) =>
        options === undefined ? invoke("sokami:app:relaunch") : invoke("sokami:app:relaunch", options),
      setLocale: (nextLocale) => invoke("sokami:app:set-locale", nextLocale),
      openChromiumLicenses: () => invoke("sokami:app:open-chromium-licenses"),
      activity: () => invoke("sokami:app:activity"),
    },
    storage: {
      inspectTarget: (target) => invoke("sokami:storage:inspect-target", target),
      changeHome: (options) => invoke("sokami:storage:change-home", options),
    },
    paths: () => invoke("sokami:paths"),
  },
};

contextBridge.exposeInMainWorld("sokami", bridge);
