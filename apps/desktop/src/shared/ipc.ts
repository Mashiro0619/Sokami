// The IPC channel table shared by the main process and the preload: channel names, arguments, results. Types and constants only.

import type { StartFailure } from "@sokami/host-platform/protocol";

/** Where the active Sokami home directory came from. Must stay assignable to `HomeSource` of `desktop-native`. */
export type HomeSource = "env" | "custom" | "default";

/** The root, data and log directories. Must stay assignable to `NativePaths` of `desktop-native`. */
export interface NativePaths {
  readonly root: string;
  readonly data: string;
  readonly logs: string;
  readonly source: HomeSource;
}

/** Why a candidate target folder cannot be used as the Sokami home directory. */
export type HomeTargetRejectReason =
  | "not_absolute"
  | "same_as_current"
  | "inside_current"
  | "contains_current"
  | "drive_root"
  | "not_directory"
  | "inaccessible";

/** Contents classification of a valid candidate home directory. */
export type HomeTargetState = "empty" | "has_sokami_data" | "non_empty";

/** How to switch to a new home directory. */
export type HomeChangeMode = "migrate" | "switch";

/** Outcome of inspecting a candidate home directory. Must stay assignable to `HomeTargetInspection`. */
export type HomeTargetInspection =
  | { readonly ok: false; readonly reason: HomeTargetRejectReason }
  | {
      readonly ok: true;
      readonly target: string;
      readonly state: HomeTargetState;
      readonly recommendedMode: HomeChangeMode;
    };

/** Parameters for migrating or switching the Sokami home directory. */
export interface ChangeHomeOptions {
  readonly target: string;
  readonly mode: HomeChangeMode;
  readonly removeOld?: boolean;
}

/** The state of the Host process. Must stay assignable to the `HostStatus` of the desktop plugin `connection`. */
export type HostStatus =
  | { state: "starting" }
  | { state: "running" }
  | { state: "exited"; code: number | null; failure?: StartFailure };

/** Light or dark. */
export type Theme = "light" | "dark";

/** One font family installed on the host OS. Must stay assignable to `SystemFont` of `desktop-native`. */
export interface SystemFont {
  readonly name: string;
  readonly monospace: boolean;
  readonly cjk: boolean;
}

/** Category of an installed external editor or terminal. Must stay assignable to `ExternalIdeKind` of `desktop-native`. */
export type ExternalIdeKind =
  | "vscode"
  | "vscode-insiders"
  | "cursor"
  | "windsurf"
  | "antigravity"
  | "jetbrains"
  | "visual-studio"
  | "windows-terminal"
  | "custom";

/** One detected external editor or terminal on the host OS. Must stay assignable to `ExternalIde` of `desktop-native`. */
export interface ExternalIde {
  readonly id: string;
  readonly name: string;
  readonly kind: ExternalIdeKind;
  readonly executable: string;
}

/** Request to open a directory or file[:line[:column]] in an external editor. Must stay assignable to `OpenInIdeRequest` of `desktop-native`. */
export interface OpenInIdeRequest {
  readonly ideId: string;
  readonly path: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly customCommand?: string;
}

/** One file-type filter entry accepted by native open/save dialogs. Must stay assignable to `DialogFileFilter` of `desktop-native`. */
export interface DialogFileFilter {
  readonly name: string;
  readonly extensions: readonly string[];
}

/** Request to pick local files via a native open dialog. Must stay assignable to `PickFilesOptions` of `desktop-native`. */
export interface PickFilesOptions {
  readonly title: string;
  readonly multiple?: boolean;
  readonly filters?: readonly DialogFileFilter[];
}

/** Request to save a UTF-8 text file via a native save dialog. Must stay assignable to `SaveTextFileOptions` of `desktop-native`. */
export interface SaveTextFileOptions {
  readonly title: string;
  readonly defaultPath?: string;
  readonly content: string;
  readonly filters?: readonly DialogFileFilter[];
}

/** Payload for a native OS notification toast. Must stay assignable to `NativeNotificationPayload` of `desktop-native`. */
export interface NativeNotificationPayload {
  readonly tag: string;
  readonly title: string;
  readonly body: string;
  readonly silent?: boolean;
  readonly sessionId?: string;
}

/** Event sent when the user clicks an OS notification toast. */
export interface NativeNotificationClickEvent {
  readonly tag: string;
  readonly sessionId?: string;
}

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
  "sokami:window:is-focused": { args: []; result: boolean };
  "sokami:window:flash-frame": { args: [flash: boolean]; result: undefined };
  "sokami:window:set-title-bar-overlay": { args: [colors: { color: string; symbolColor: string }]; result: undefined };
  "sokami:theme:system": { args: []; result: Theme };
  "sokami:theme:remember": { args: [resolved: Theme]; result: undefined };
  "sokami:fonts:list": { args: []; result: readonly SystemFont[] };
  "sokami:ide:detect": { args: [options?: { readonly refresh?: boolean }]; result: readonly ExternalIde[] };
  "sokami:ide:open": { args: [request: OpenInIdeRequest]; result: undefined };
  "sokami:dialog:pick-folder": { args: [options: { title: string }]; result: string | null };
  "sokami:dialog:pick-files": { args: [options: PickFilesOptions]; result: string[] };
  "sokami:dialog:save-text-file": { args: [options: SaveTextFileOptions]; result: string | null };
  "sokami:notification:show": { args: [payload: NativeNotificationPayload]; result: boolean };
  "sokami:shell:open-external": { args: [url: string]; result: undefined };
  "sokami:shell:show-item-in-folder": { args: [path: string]; result: undefined };
  "sokami:shell:open-folder": { args: [which: "root" | "data" | "logs"]; result: undefined };
  "sokami:storage:inspect-target": { args: [target: string]; result: HomeTargetInspection };
  "sokami:storage:change-home": { args: [options: ChangeHomeOptions]; result: boolean };
  "sokami:paths": { args: []; result: NativePaths };
}

/** Every channel the main process sends events on, with its payload. */
export interface IpcEvents {
  "sokami:host:status-changed": HostStatus;
  "sokami:window:maximized-changed": boolean;
  "sokami:theme:system-changed": Theme;
  "sokami:notification:clicked": NativeNotificationClickEvent;
}

/** The channel that carries the GUI connection's port to the preload, and the message the preload re-posts to the page. */
export const HOST_PORT_CHANNEL = "sokami:host-port";

/** Prefixes of the two window arguments the preload reads its boot data from. */
export const BOOT_ARGUMENT = {
  appVersion: "--sokami-app-version=",
  theme: "--sokami-theme=",
} as const;
