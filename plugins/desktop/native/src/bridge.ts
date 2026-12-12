// Shared pure IPC DTO types exchanged between Electron main/preload (`apps/desktop`) and `@sokami/desktop-native`.
// Zero Cordis / runtime dependencies so `tsconfig.preload.json`, `tsconfig.desktop.json`, and `tsconfig.host.json` can all type-import it.

/** Light or dark. */
export type SystemTheme = "light" | "dark";

/** Official shadcn neutral base color palettes cached for cold-start rendering. */
export type ThemeBaseColor = "neutral" | "stone" | "zinc" | "mauve" | "olive" | "mist" | "taupe";

/** One font family installed on the host OS. */
export interface SystemFont {
  readonly name: string;
  readonly monospace: boolean;
  readonly cjk: boolean;
}

/** Category of an installed external editor or terminal. */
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

/** One detected external editor or terminal on the host OS. */
export interface ExternalIde {
  readonly id: string;
  readonly name: string;
  readonly kind: ExternalIdeKind;
  readonly executable: string;
}

/** Request to open a directory or file[:line[:column]] in an external editor. */
export interface OpenInIdeRequest {
  readonly ideId: string;
  readonly path: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly customCommand?: string;
}

/** Where the active Sokami home directory came from. */
export type HomeSource = "env" | "custom" | "default";

/** The root, data, log and plugin directories, plus how the root was chosen. */
export interface NativePaths {
  readonly root: string;
  readonly data: string;
  readonly logs: string;
  readonly plugins: string;
  readonly source: HomeSource;
}

/** Options for relaunching the desktop application. */
export interface RelaunchOptions {
  /** When true, starts the next instance with `--safe-mode` (external plugins disabled). */
  readonly safeMode?: boolean;
}

/** Why a candidate target folder cannot be used as the Sokami home directory. */
export type HomeTargetRejectReason =
  | "not_absolute"
  | "same_as_current"
  | "inside_current"
  | "contains_current"
  | "installation_overlap"
  | "drive_root"
  | "not_directory"
  | "inaccessible";

/** Contents classification of a valid candidate home directory. */
export type HomeTargetState = "empty" | "has_sokami_data";

/** How to switch to a new home directory. */
export type HomeChangeMode = "migrate" | "switch";

/** Outcome of inspecting a user-selected candidate home directory. */
export type HomeTargetInspection =
  | { readonly ok: false; readonly reason: HomeTargetRejectReason }
  | {
      readonly ok: true;
      readonly target: string;
      readonly state: HomeTargetState;
      readonly dedicatedSubdirectory?: boolean;
      readonly canRemoveOld?: boolean;
      readonly recommendedMode: HomeChangeMode;
    };

/** Parameters for migrating or switching the Sokami home directory. */
export interface ChangeHomeOptions {
  readonly target: string;
  readonly mode: HomeChangeMode;
  readonly removeOld?: boolean;
}

/** One file-type filter entry accepted by native open/save dialogs. */
export interface DialogFileFilter {
  readonly name: string;
  readonly extensions: readonly string[];
}

/** Options for picking local files via a native open dialog. */
export interface PickFilesOptions {
  readonly title: string;
  readonly multiple?: boolean;
  readonly filters?: readonly DialogFileFilter[];
}

/** Options for saving a UTF-8 text file via a native save dialog. */
export interface SaveTextFileOptions {
  /** Require a new file. Never truncate an existing destination. */
  readonly createOnly?: boolean;
  readonly title: string;
  readonly defaultPath?: string;
  readonly content: string;
  readonly filters?: readonly DialogFileFilter[];
}

/** Options for saving a base64-encoded binary file (e.g. PNG screenshot) via a native save dialog. */
export interface SaveBinaryFileOptions {
  readonly title: string;
  readonly defaultPath?: string;
  readonly dataBase64: string;
  readonly filters?: readonly DialogFileFilter[];
}

/** Viewport rectangle inside the calling window (CSS pixels, relative to contentView top-left). */
export interface BrowserViewportBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Synchronizes the isolated `WebContentsView` attachment, bounds, and occlusion state for the calling window. */
export interface BrowserViewportRequest {
  readonly tabId: string | null;
  readonly bounds?: BrowserViewportBounds;
  readonly visible: boolean;
  /** When hiding a visible tab (e.g. behind a dialog/popover), optionally return a static snapshot for the same navigation. */
  readonly captureSnapshot?: boolean;
}

/** Result returned by `native.browser.setViewport`. */
export interface BrowserViewportResult {
  readonly snapshotDataUrl?: string;
  readonly snapshotTabId?: string;
  readonly snapshotNavigationRevision?: number;
}

/** Stages an HTML/SVG artifact document behind `sokami-artifact://` with authoritative HTTP CSP headers. */
export interface StageArtifactRequest {
  readonly html: string;
  readonly kind: "html" | "svg";
  readonly allowExternal?: boolean;
}

/** Payload for a native OS notification toast. */
export interface NativeNotificationPayload {
  readonly tag: string;
  readonly title: string;
  readonly body: string;
  readonly silent?: boolean;
  readonly sessionId?: string;
}

/** Event fired when the user clicks a native OS notification. */
export interface NativeNotificationClickEvent {
  readonly tag: string;
  readonly sessionId?: string;
}

/** Supported UI languages. */
export type AppLocale = "zh-CN" | "en-US";

/** What closing the last visible desktop window does. */
export type CloseBehavior = "when_busy" | "tray" | "quit";

/** Persisted system tray and window-close preferences (owned by main process `window-state.json`). */
export interface TrayPrefs {
  readonly closeBehavior: CloseBehavior;
  readonly alwaysShow: boolean;
}

/** Installed platform and Windows distribution format. */
export type InstallMode = "nsis" | "portable" | "zip" | "macos" | "linux" | "unpackaged";

/** State machine of the three-target desktop updater. */
export type UpdateState =
  | {
      readonly status: "unsupported";
      readonly reason: "unpackaged" | "unconfigured" | "manual";
      readonly downloadPageUrl?: string;
      readonly architecture?: string;
      readonly installMode: InstallMode;
    }
  | { readonly status: "idle"; readonly installMode: InstallMode; readonly checkedAt?: number }
  | { readonly status: "checking"; readonly installMode: InstallMode; readonly manual: boolean }
  | {
      readonly status: "available";
      readonly installMode: InstallMode;
      readonly revision: number;
      readonly version: string;
      /** Verified release notes link (same-origin as update feed or `github.com` only). */
      readonly notesUrl: string;
      /** Fixed build-time release download page URL (never overridden by remote `latest.yml`). */
      readonly downloadPageUrl: string;
      readonly bytes?: number;
      readonly canAutoInstall: boolean;
    }
  | {
      readonly status: "downloading";
      readonly installMode: "nsis";
      readonly revision: number;
      readonly version: string;
      readonly percent: number;
    }
  | {
      readonly status: "ready";
      readonly installMode: "nsis";
      readonly revision: number;
      readonly version: string;
      readonly notesUrl: string;
    }
  | {
      readonly status: "error";
      readonly installMode: InstallMode;
      readonly stage: "check" | "download" | "verify";
      readonly downloadPageUrl?: string;
      readonly version?: string;
      readonly message: string;
    };

/** Aggregated background activity counts across Host and updater (for quit/update confirmation). */
export interface NativeActivityCounts {
  readonly total: number;
  readonly runningTurns: number;
  readonly backgroundJobs: number;
  readonly runningTerminals: number;
  readonly pluginInstalls: number;
  readonly downloadingUpdate: boolean;
}

/** Main never receives document contents. Each renderer validates its inspected revisions before acting. */
export type DocumentCloseScope =
  | { readonly projectId: string }
  | { readonly sessionId: string; readonly saveOnly?: true };
export interface DocumentCloseRequest {
  readonly id: string;
  readonly ticket: string;
  readonly action: "inspect" | "save" | "discard";
  readonly scope?: DocumentCloseScope;
}
export interface DocumentCloseReply {
  readonly id: string;
  readonly ok: boolean;
  readonly paths: readonly string[];
}
