// The IPC channel table shared by the main process and the preload: channel names, arguments, results. Types and constants only.

import type {
  AppLocale,
  BrowserViewportBounds,
  BrowserViewportRequest,
  BrowserViewportResult,
  ChangeHomeOptions,
  CloseBehavior,
  DialogFileFilter,
  DocumentCloseReply,
  DocumentCloseRequest,
  DocumentCloseScope,
  ExternalIde,
  ExternalIdeKind,
  HomeChangeMode,
  HomeSource,
  HomeTargetInspection,
  HomeTargetRejectReason,
  HomeTargetState,
  InstallMode,
  NativeActivityCounts,
  NativeNotificationClickEvent,
  NativeNotificationPayload,
  NativePaths,
  OpenInIdeRequest,
  PickFilesOptions,
  RelaunchOptions,
  SaveBinaryFileOptions,
  SaveTextFileOptions,
  StageArtifactRequest,
  SystemFont,
  SystemTheme,
  ThemeBaseColor,
  TrayPrefs,
  UpdateState,
} from "@sokami/desktop-native/bridge";
import type { StartFailure } from "@sokami/host-platform/protocol";

export type {
  AppLocale,
  BrowserViewportBounds,
  BrowserViewportRequest,
  BrowserViewportResult,
  ChangeHomeOptions,
  CloseBehavior,
  DialogFileFilter,
  ExternalIde,
  ExternalIdeKind,
  HomeChangeMode,
  HomeSource,
  HomeTargetInspection,
  HomeTargetRejectReason,
  HomeTargetState,
  InstallMode,
  NativeActivityCounts,
  NativeNotificationClickEvent,
  NativeNotificationPayload,
  NativePaths,
  OpenInIdeRequest,
  PickFilesOptions,
  RelaunchOptions,
  SaveBinaryFileOptions,
  SaveTextFileOptions,
  StageArtifactRequest,
  SystemFont,
  ThemeBaseColor,
  TrayPrefs,
  UpdateState,
};

/** Light or dark. */
export type Theme = SystemTheme;

/** The state of the Host process. Must stay assignable to the `HostStatus` of the desktop plugin `connection`. */
export type HostStatus =
  | { state: "starting" }
  | { state: "running" }
  | { state: "exited"; code: number | null; failure?: StartFailure };

/** Every `ipcRenderer.invoke` channel: its arguments and what the call fulfils with. */
export interface IpcInvoke {
  "sokami:documents:dirty": { args: [dirty: boolean]; result: undefined };
  "sokami:documents:reply": { args: [reply: DocumentCloseReply]; result: undefined };
  "sokami:documents:remove": { args: [scope: DocumentCloseScope]; result: boolean };
  "sokami:profile-patch": { args: []; result: unknown };
  "sokami:startup-failure": { args: [report: { reason: string; details: string }]; result: undefined };
  "sokami:host:connect": { args: []; result: undefined };
  "sokami:host:status": { args: []; result: HostStatus };
  "sokami:host:restart": { args: []; result: undefined };
  "sokami:host:force-restart": { args: [options?: { readonly disablePlugins?: boolean }]; result: undefined };
  "sokami:app:relaunch": { args: [options?: RelaunchOptions]; result: undefined };
  "sokami:app:set-locale": { args: [locale: AppLocale]; result: undefined };
  "sokami:app:open-chromium-licenses": { args: []; result: undefined };
  "sokami:app:activity": { args: []; result: NativeActivityCounts };
  "sokami:window:is-focused": { args: []; result: boolean };
  "sokami:window:flash-frame": { args: [flash: boolean]; result: undefined };
  "sokami:window:set-title-bar-overlay": { args: [colors: { color: string; symbolColor: string }]; result: undefined };
  "sokami:window:open-new": { args: []; result: undefined };
  "sokami:tray:get-prefs": { args: []; result: TrayPrefs };
  "sokami:tray:set-prefs": { args: [patch: Partial<TrayPrefs>]; result: TrayPrefs };
  "sokami:update:get-state": { args: []; result: UpdateState };
  "sokami:update:check": { args: []; result: undefined };
  "sokami:update:download": { args: [expectedRevision: number]; result: undefined };
  "sokami:update:cancel-download": { args: []; result: undefined };
  "sokami:update:install": { args: [expectedRevision: number]; result: undefined };
  "sokami:theme:system": { args: []; result: Theme };
  "sokami:theme:remember": { args: [resolved: Theme, baseColor?: ThemeBaseColor]; result: undefined };
  "sokami:fonts:list": { args: []; result: readonly SystemFont[] };
  "sokami:ide:detect": { args: [options?: { readonly refresh?: boolean }]; result: readonly ExternalIde[] };
  "sokami:ide:open": { args: [request: OpenInIdeRequest]; result: undefined };
  "sokami:dialog:pick-folder": { args: [options: { title: string }]; result: string | null };
  "sokami:dialog:pick-files": { args: [options: PickFilesOptions]; result: string[] };
  "sokami:dialog:save-text-file": { args: [options: SaveTextFileOptions]; result: string | null };
  "sokami:dialog:save-binary-file": { args: [options: SaveBinaryFileOptions]; result: string | null };
  "sokami:browser:set-viewport": { args: [request: BrowserViewportRequest]; result: BrowserViewportResult };
  "sokami:browser:focus-view": { args: [tabId: string]; result: undefined };
  "sokami:artifact:stage": { args: [request: StageArtifactRequest]; result: string | null };
  "sokami:artifact:release": { args: [url: string]; result: boolean };
  "sokami:notification:claim": { args: [eventKey: string, visible: boolean, flash: boolean]; result: boolean };
  "sokami:notification:show": { args: [payload: NativeNotificationPayload]; result: boolean };
  "sokami:shell:open-external": { args: [url: string]; result: undefined };
  "sokami:shell:show-item-in-folder": { args: [path: string]; result: undefined };
  "sokami:shell:open-folder": { args: [which: "root" | "data" | "logs" | "plugins"]; result: undefined };
  "sokami:storage:inspect-target": { args: [target: string]; result: HomeTargetInspection };
  "sokami:storage:change-home": { args: [options: ChangeHomeOptions]; result: boolean };
  "sokami:paths": { args: []; result: NativePaths };
}

/** Every channel the main process sends events on, with its payload. */
export interface IpcEvents {
  "sokami:window:focus-changed": boolean;
  "sokami:documents:close": DocumentCloseRequest;
  "sokami:host:status-changed": HostStatus;
  "sokami:theme:system-changed": Theme;
  "sokami:tray:prefs-changed": TrayPrefs;
  "sokami:update:state-changed": UpdateState;
  "sokami:notification:clicked": NativeNotificationClickEvent;
}

/** The channel that carries the GUI connection's port to the preload, and the message the preload re-posts to the page. */
export const HOST_PORT_CHANNEL = "sokami:host-port";

/** Prefixes of the window arguments the preload reads its boot data from. */
export const BOOT_ARGUMENT = {
  appVersion: "--sokami-app-version=",
  theme: "--sokami-theme=",
  baseColor: "--sokami-base-color=",
  locale: "--sokami-locale=",
  safeMode: "--sokami-safe-mode=1",
  hasExternalPlugins: "--sokami-has-plugins=1",
} as const;
