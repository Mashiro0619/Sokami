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

// Apply the resolved boot theme as soon as `<html>` is inserted so the first paint never flashes light under dark mode.
const applyBootTheme = (): boolean => {
  if (document.documentElement === null) return false;
  document.documentElement.classList.toggle("dark", theme === "dark");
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
      isFocused: () => invoke("sokami:window:is-focused"),
      flashFrame: (flash) => invoke("sokami:window:flash-frame", flash),
      setTitleBarOverlay: (colors) => invoke("sokami:window:set-title-bar-overlay", colors),
    },
    theme: {
      system: () => invoke("sokami:theme:system"),
      onSystemChange: events("sokami:theme:system-changed"),
      remember: (resolved) => invoke("sokami:theme:remember", resolved),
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
    },
    notifications: {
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
    app: {
      relaunch: (options) =>
        options === undefined ? invoke("sokami:app:relaunch") : invoke("sokami:app:relaunch", options),
    },
    storage: {
      inspectTarget: (target) => invoke("sokami:storage:inspect-target", target),
      changeHome: (options) => invoke("sokami:storage:change-home", options),
    },
    paths: () => invoke("sokami:paths"),
  },
};

contextBridge.exposeInMainWorld("sokami", bridge);
