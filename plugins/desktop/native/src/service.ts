// NativeService: ctx.native. Forwards to the preload bridge and fans the two change events out to plugin listeners.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { Source } from "@sokami/store";
import type {
  BrowserViewportBounds,
  BrowserViewportRequest,
  BrowserViewportResult,
  ChangeHomeOptions,
  DialogFileFilter,
  ExternalIde,
  ExternalIdeKind,
  HomeChangeMode,
  HomeSource,
  HomeTargetInspection,
  HomeTargetRejectReason,
  HomeTargetState,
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
} from "./bridge.ts";

export type {
  BrowserViewportBounds,
  BrowserViewportRequest,
  BrowserViewportResult,
  ChangeHomeOptions,
  DialogFileFilter,
  ExternalIde,
  ExternalIdeKind,
  HomeChangeMode,
  HomeSource,
  HomeTargetInspection,
  HomeTargetRejectReason,
  HomeTargetState,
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
};

/** The system capabilities the preload exposes; implemented by `apps/desktop`. */
export interface NativeBridge {
  window: {
    isFocused(): Promise<boolean>;
    flashFrame(flash: boolean): Promise<void>;
    /** Both colours are `#rrggbb`. */
    setTitleBarOverlay(colors: { color: string; symbolColor: string }): Promise<void>;
  };
  theme: {
    system(): Promise<SystemTheme>;
    onSystemChange(listener: (theme: SystemTheme) => void): () => void;
    /** Stored in `window-state.json` and used as the window background at the next start. */
    remember(resolved: SystemTheme): Promise<void>;
  };
  fonts: {
    list(): Promise<readonly SystemFont[]>;
  };
  ide: {
    detect(options?: { readonly refresh?: boolean }): Promise<readonly ExternalIde[]>;
    open(request: OpenInIdeRequest): Promise<void>;
  };
  /** Resolves to `null` when the user cancels. */
  dialog: {
    pickFolder(options: { title: string }): Promise<string | null>;
    pickFiles(options: PickFilesOptions): Promise<string[]>;
    saveTextFile(options: SaveTextFileOptions): Promise<string | null>;
    saveBinaryFile?(options: SaveBinaryFileOptions): Promise<string | null>;
  };
  /** Optional isolated built-in browser viewport bridge (present on desktop Electron shell). */
  browser?: {
    setViewport(request: BrowserViewportRequest): Promise<BrowserViewportResult>;
    focusView(tabId: string): Promise<void>;
  };
  /** Optional `sokami-artifact://` protocol stager (present on desktop Electron shell). */
  artifacts?: {
    stage(request: StageArtifactRequest): Promise<string | null>;
  };
  notifications: {
    show(payload: NativeNotificationPayload): Promise<boolean>;
    onClicked(listener: (event: NativeNotificationClickEvent) => void): () => void;
  };
  files: {
    /** Electron 45 `webUtils.getPathForFile(file)`: resolves a dropped `File` to its absolute host filesystem path. */
    getPathForFile(file: File): string;
  };
  shell: {
    openExternal(url: string): Promise<void>;
    showItemInFolder(path: string): Promise<void>;
    openFolder(which: "root" | "data" | "logs" | "plugins"): Promise<void>;
  };
  app: {
    relaunch(options?: RelaunchOptions): Promise<void>;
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
  readonly systemTheme: Source<SystemTheme>;
  readonly notificationClickListeners: Set<ListenerEntry<NativeNotificationClickEvent>>;
}

/** `ctx.native`. */
export class NativeService extends Service {
  /** The application version; constant for the run. */
  readonly appVersion: string;
  /** Whether the system is light or dark right now; not the application's own theme. */
  readonly systemTheme: Source<SystemTheme>;
  readonly window: NativeBridge["window"];
  readonly theme: Pick<NativeBridge["theme"], "system" | "remember">;
  readonly dialog: Required<NativeBridge["dialog"]>;
  readonly browser: {
    setViewport(request: BrowserViewportRequest): Promise<BrowserViewportResult>;
    focusView(tabId: string): Promise<void>;
  };
  readonly artifacts: {
    stage(request: StageArtifactRequest): Promise<string | null>;
  };
  readonly files: NativeBridge["files"];
  readonly fonts: NativeBridge["fonts"];
  readonly ide: NativeBridge["ide"];
  readonly shell: NativeBridge["shell"];
  readonly app: NativeBridge["app"];
  readonly storage: NativeBridge["storage"];
  private readonly state: NativeState;

  constructor(ctx: Context, state: NativeState) {
    super(ctx, "native");
    this.state = state;
    this.appVersion = state.appVersion;
    this.systemTheme = state.systemTheme;
    const {
      window: win,
      theme,
      dialog,
      browser,
      artifacts,
      files,
      fonts,
      ide,
      shell,
      app: appBridge,
      storage,
    } = state.bridge;
    this.window = {
      isFocused: () => win.isFocused(),
      flashFrame: (flash) => win.flashFrame(flash),
      setTitleBarOverlay: (colors) => win.setTitleBarOverlay(colors),
    };
    this.theme = {
      system: () => theme.system(),
      remember: (resolved) => theme.remember(resolved),
    };
    this.dialog = {
      pickFolder: (options) => dialog.pickFolder(options),
      pickFiles: (options) => dialog.pickFiles(options),
      saveTextFile: (options) => dialog.saveTextFile(options),
      saveBinaryFile: (options) => (dialog.saveBinaryFile ? dialog.saveBinaryFile(options) : Promise.resolve(null)),
    };
    this.browser = {
      setViewport: (request) => (browser ? browser.setViewport(request) : Promise.resolve({})),
      focusView: (tabId) => (browser ? browser.focusView(tabId) : Promise.resolve()),
    };
    this.artifacts = {
      stage: (request) => (artifacts ? artifacts.stage(request) : Promise.resolve(null)),
    };
    this.files = {
      getPathForFile: (file) => files.getPathForFile(file),
    };
    this.fonts = {
      list: () => fonts.list(),
    };
    this.ide = {
      detect: (options) => ide.detect(options),
      open: (request) => ide.open(request),
    };
    this.shell = {
      openExternal: (url) => shell.openExternal(url),
      showItemInFolder: (path) => shell.showItemInFolder(path),
      openFolder: (which) => shell.openFolder(which),
    };
    this.app = {
      relaunch: (options) => appBridge.relaunch(options),
    };
    this.storage = {
      inspectTarget: (target) => storage.inspectTarget(target),
      changeHome: (options) => storage.changeHome(options),
    };
  }

  /** Native OS notifications. A getter so click listeners belong to the registering plugin. */
  get notifications(): NativeBridge["notifications"] {
    const ctx = this.ctx;
    const { bridge, notificationClickListeners } = this.state;
    return {
      show: (payload) => bridge.notifications.show(payload),
      onClicked: (listener) => register(ctx, notificationClickListeners, listener),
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
