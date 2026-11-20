// The IPC channel table shared by the main process and the preload: channel names, arguments, results. Types and constants only.

import type { StartFailure } from "@sokami/host-platform/protocol";

/** The state of the Host process. Must stay assignable to the `HostStatus` of the desktop plugin `connection`. */
export type HostStatus =
  | { state: "starting" }
  | { state: "running" }
  | { state: "exited"; code: number | null; failure?: StartFailure };

/** Light or dark. */
export type Theme = "light" | "dark";

/** Every `ipcRenderer.invoke` channel: its arguments and what the call fulfils with. */
export interface IpcInvoke {
  "sokami:profile-patch": { args: []; result: unknown };
  "sokami:startup-failure": { args: [report: { reason: string; details: string }]; result: undefined };
  "sokami:host:connect": { args: []; result: undefined };
  "sokami:host:status": { args: []; result: HostStatus };
  "sokami:host:restart": { args: []; result: undefined };
  "sokami:host:force-restart": { args: []; result: undefined };
  "sokami:window:minimize": { args: []; result: undefined };
  "sokami:window:toggle-maximize": { args: []; result: undefined };
  "sokami:window:close": { args: []; result: undefined };
  "sokami:window:is-maximized": { args: []; result: boolean };
  "sokami:window:set-title-bar-overlay": { args: [colors: { color: string; symbolColor: string }]; result: undefined };
  "sokami:theme:system": { args: []; result: Theme };
  "sokami:theme:remember": { args: [resolved: Theme]; result: undefined };
  "sokami:dialog:pick-folder": { args: [options: { title: string }]; result: string | null };
  "sokami:shell:open-external": { args: [url: string]; result: undefined };
  "sokami:shell:show-item-in-folder": { args: [path: string]; result: undefined };
  "sokami:shell:open-folder": { args: [which: "data" | "logs"]; result: undefined };
  "sokami:paths": { args: []; result: { data: string; logs: string } };
}

/** Every channel the main process sends events on, with its payload. */
export interface IpcEvents {
  "sokami:host:status-changed": HostStatus;
  "sokami:window:maximized-changed": boolean;
  "sokami:theme:system-changed": Theme;
}

/** The channel that carries the GUI connection's port to the preload, and the message the preload re-posts to the page. */
export const HOST_PORT_CHANNEL = "sokami:host-port";

/** Prefixes of the two window arguments the preload reads its boot data from. */
export const BOOT_ARGUMENT = {
  appVersion: "--sokami-app-version=",
  theme: "--sokami-theme=",
} as const;
