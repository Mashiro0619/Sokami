// NativeService: ctx.native. Forwards to the preload bridge and fans the two change events out to plugin listeners.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { Source } from "@sokami/store";

/** Light or dark. */
export type SystemTheme = "light" | "dark";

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

/** The root, data and log directories, plus how the root was chosen. */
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

/** Outcome of inspecting a user-selected candidate home directory. */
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
  readonly title: string;
  readonly defaultPath?: string;
  readonly content: string;
  readonly filters?: readonly DialogFileFilter[];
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

/** The system capabilities the preload exposes; implemented by `apps/desktop`. */
export interface NativeBridge {
  window: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
    isMaximized(): Promise<boolean>;
    isFocused?(): Promise<boolean>;
    flashFrame?(flash: boolean): Promise<void>;
    onMaximizedChange(listener: (maximized: boolean) => void): () => void;
    /** Both colours are `#rrggbb`. */
    setTitleBarOverlay(colors: { color: string; symbolColor: string }): Promise<void>;
  };
  theme: {
    system(): Promise<SystemTheme>;
    onSystemChange(listener: (theme: SystemTheme) => void): () => void;
    /** Stored in `window-state.json` and used as the window background at the next start. */
    remember(resolved: SystemTheme): Promise<void>;
  };
  fonts?: {
    list(): Promise<readonly SystemFont[]>;
  };
  ide?: {
    detect(options?: { readonly refresh?: boolean }): Promise<readonly ExternalIde[]>;
    open(request: OpenInIdeRequest): Promise<void>;
  };
  /** Resolves to `null` when the user cancels. */
  dialog: {
    pickFolder(options: { title: string }): Promise<string | null>;
    pickFiles?(options: PickFilesOptions): Promise<string[]>;
    saveTextFile?(options: SaveTextFileOptions): Promise<string | null>;
  };
  notifications?: {
    show(payload: NativeNotificationPayload): Promise<boolean>;
    onClicked(listener: (event: NativeNotificationClickEvent) => void): () => void;
  };
  files?: {
    /** Electron 45 `webUtils.getPathForFile(file)`: resolves a dropped `File` to its absolute host filesystem path. */
    getPathForFile(file: File): string;
  };
  shell: {
    openExternal(url: string): Promise<void>;
    showItemInFolder(path: string): Promise<void>;
    openFolder(which: "root" | "data" | "logs"): Promise<void>;
  };
  storage: {
    inspectTarget(target: string): Promise<HomeTargetInspection>;
    /** Confirms in the main process, then migrates or switches and relaunches. Resolves to `false` when cancelled. */
    changeHome(options: ChangeHomeOptions): Promise<boolean>;
  };
  paths(): Promise<NativePaths>;
}

/** One registered change listener and the plugin that registered it. */
export interface ListenerEntry<T> {
  readonly listener: (value: T) => void;
  readonly owner: string;
}

/** What the service needs from `apply`. */
export interface NativeState {
  readonly appVersion: string;
  readonly bridge: NativeBridge;
  readonly maximized: Source<boolean>;
  readonly systemTheme: Source<SystemTheme>;
  readonly maximizedListeners: Set<ListenerEntry<boolean>>;
  readonly systemThemeListeners: Set<ListenerEntry<SystemTheme>>;
  readonly notificationClickListeners: Set<ListenerEntry<NativeNotificationClickEvent>>;
}

/** `ctx.native`. */
export class NativeService extends Service {
  /** The application version; constant for the run. */
  readonly appVersion: string;
  /** Whether this window is maximized right now. */
  readonly maximized: Source<boolean>;
  /** Whether the system is light or dark right now; not the application's own theme. */
  readonly systemTheme: Source<SystemTheme>;
  readonly dialog: {
    pickFolder(options: { title: string }): Promise<string | null>;
    pickFiles(options: PickFilesOptions): Promise<string[]>;
    saveTextFile(options: SaveTextFileOptions): Promise<string | null>;
  };
  readonly files: {
    getPathForFile(file: File): string;
  };
  readonly fonts: {
    list(): Promise<readonly SystemFont[]>;
  };
  readonly ide: {
    detect(options?: { readonly refresh?: boolean }): Promise<readonly ExternalIde[]>;
    open(request: OpenInIdeRequest): Promise<void>;
  };
  readonly shell: NativeBridge["shell"];
  readonly storage: NativeBridge["storage"];
  private readonly state: NativeState;

  constructor(ctx: Context, state: NativeState) {
    super(ctx, "native");
    this.state = state;
    this.appVersion = state.appVersion;
    this.maximized = state.maximized;
    this.systemTheme = state.systemTheme;
    const { dialog, files, fonts, ide, shell, storage } = state.bridge;
    this.dialog = {
      pickFolder: (options) => dialog.pickFolder(options),
      pickFiles: (options) => dialog.pickFiles?.(options) ?? Promise.resolve([]),
      saveTextFile: (options) => dialog.saveTextFile?.(options) ?? Promise.resolve(null),
    };
    this.files = {
      getPathForFile: (file) => files?.getPathForFile(file) ?? "",
    };
    this.fonts = {
      list: () => fonts?.list() ?? Promise.resolve([]),
    };
    this.ide = {
      detect: (options) => ide?.detect(options) ?? Promise.resolve([]),
      open: (request) => (ide !== undefined ? ide.open(request) : Promise.reject(new Error("sokami.ide.unsupported"))),
    };
    this.shell = {
      openExternal: (url) => shell.openExternal(url),
      showItemInFolder: (path) => shell.showItemInFolder(path),
      openFolder: (which) => shell.openFolder(which),
    };
    this.storage = {
      inspectTarget: (target) => storage.inspectTarget(target),
      changeHome: (options) => storage.changeHome(options),
    };
  }

  /** Window control. A getter so that a listener registration belongs to the plugin that reads it. */
  get window(): {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
    isMaximized(): Promise<boolean>;
    isFocused(): Promise<boolean>;
    flashFrame(flash: boolean): Promise<void>;
    setTitleBarOverlay(colors: { color: string; symbolColor: string }): Promise<void>;
    onMaximizedChange(listener: (maximized: boolean) => void): () => void;
  } {
    // Inside a getter `this.ctx` is the caller's context.
    const ctx = this.ctx;
    const { bridge, maximizedListeners } = this.state;
    return {
      minimize: () => bridge.window.minimize(),
      toggleMaximize: () => bridge.window.toggleMaximize(),
      close: () => bridge.window.close(),
      isMaximized: () => bridge.window.isMaximized(),
      isFocused: () => bridge.window.isFocused?.() ?? Promise.resolve(true),
      flashFrame: (flash) => bridge.window.flashFrame?.(flash) ?? Promise.resolve(),
      setTitleBarOverlay: (colors) => bridge.window.setTitleBarOverlay(colors),
      onMaximizedChange: (listener) => register(ctx, maximizedListeners, listener),
    };
  }

  /** Native OS notifications. A getter so click listeners belong to the registering plugin. */
  get notifications(): {
    show(payload: NativeNotificationPayload): Promise<boolean>;
    onClicked(listener: (event: NativeNotificationClickEvent) => void): () => void;
  } {
    const ctx = this.ctx;
    const { bridge, notificationClickListeners } = this.state;
    return {
      show: (payload) => bridge.notifications?.show(payload) ?? Promise.resolve(false),
      onClicked: (listener) => register(ctx, notificationClickListeners, listener),
    };
  }

  /** System theme. A getter for the same reason as `window`. */
  get theme(): NativeBridge["theme"] {
    const ctx = this.ctx;
    const { bridge, systemThemeListeners } = this.state;
    return {
      system: () => bridge.theme.system(),
      remember: (resolved) => bridge.theme.remember(resolved),
      onSystemChange: (listener) => register(ctx, systemThemeListeners, listener),
    };
  }

  /** The root, data and log directories, for display. */
  paths(): Promise<NativePaths> {
    return this.state.bridge.paths();
  }
}

function register<T>(ctx: Context, listeners: Set<ListenerEntry<T>>, listener: (value: T) => void): () => void {
  return ctx.effect(() => {
    const entry: ListenerEntry<T> = { listener, owner: ctx.fiber.name };
    listeners.add(entry);
    return () => {
      listeners.delete(entry);
    };
  });
}
