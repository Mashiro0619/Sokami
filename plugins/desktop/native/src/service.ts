// NativeService: ctx.native. Forwards to the preload bridge and fans system, tray, update, and notification events out to plugins.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { Source } from "@sokami/store";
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
} from "./bridge.ts";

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
  SystemTheme,
  ThemeBaseColor,
  TrayPrefs,
  UpdateState,
};

/** The system capabilities the preload exposes; implemented by `apps/desktop`. */
export interface NativeBridge {
  window: {
    updateDirtyDocuments(dirty: boolean): Promise<void>;
    onDocumentClose(listener: (request: DocumentCloseRequest) => void): () => void;
    replyDocumentClose(reply: DocumentCloseReply): Promise<void>;
    prepareDocumentRemoval(scope: DocumentCloseScope): Promise<boolean>;
    isFocused(): Promise<boolean>;
    onFocusChange(listener: (focused: boolean) => void): () => void;
    flashFrame(flash: boolean): Promise<void>;
    /** Both colours are `#rrggbb`. */
    setTitleBarOverlay(colors: { color: string; symbolColor: string }): Promise<void>;
    /** Opens an additional desktop window sharing the same Host process. */
    openNew?(): Promise<void>;
  };
  theme: {
    system(): Promise<SystemTheme>;
    onSystemChange(listener: (theme: SystemTheme) => void): () => void;
    /** Stored in `window-state.json` and used as the window background & palette at the next start. */
    remember(resolved: SystemTheme, baseColor?: ThemeBaseColor): Promise<void>;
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
    release?(url: string): Promise<boolean>;
  };
  notifications: {
    claim(eventKey: string, visible: boolean, flash: boolean): Promise<boolean>;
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
  /** Optional system tray & close-behavior preferences (present on desktop Electron shell). */
  tray?: {
    getPrefs(): Promise<TrayPrefs>;
    setPrefs(patch: Partial<TrayPrefs>): Promise<TrayPrefs>;
    onPrefsChanged(listener: (prefs: TrayPrefs) => void): () => void;
  };
  /** Optional three-target desktop updater bridge (present on desktop Electron shell). */
  update?: {
    getState(): Promise<UpdateState>;
    onStateChanged(listener: (state: UpdateState) => void): () => void;
    check(): Promise<void>;
    download(expectedRevision: number): Promise<void>;
    cancelDownload(): Promise<void>;
    install(expectedRevision: number): Promise<void>;
  };
  app: {
    relaunch(options?: RelaunchOptions): Promise<void>;
    setLocale?(locale: AppLocale): Promise<void>;
    openChromiumLicenses?(): Promise<void>;
    activity?(): Promise<NativeActivityCounts>;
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

/** Default tray prefs used when running without the Electron tray bridge (e.g. unit tests). */
export const DEFAULT_TRAY_PREFS: TrayPrefs = { closeBehavior: "when_busy", alwaysShow: false };

/** Default update state used when running without the Electron updater bridge. */
export const DEFAULT_UPDATE_STATE: UpdateState = {
  status: "unsupported",
  reason: "unpackaged",
  installMode: "unpackaged",
};

const EMPTY_ACTIVITY_COUNTS: NativeActivityCounts = {
  total: 0,
  runningTurns: 0,
  backgroundJobs: 0,
  runningTerminals: 0,
  pluginInstalls: 0,
  downloadingUpdate: false,
};

/** What the service needs from `apply`. */
export interface NativeState {
  readonly appVersion: string;
  readonly bridge: NativeBridge;
  readonly systemTheme: Source<SystemTheme>;
  readonly trayPrefs: Source<TrayPrefs>;
  readonly updateState: Source<UpdateState>;
  readonly notificationClickListeners: Set<ListenerEntry<NativeNotificationClickEvent>>;
}

/** `ctx.native`. */
export class NativeService extends Service {
  /** The application version; constant for the run. */
  readonly appVersion: string;
  /** Whether the system is light or dark right now; not the application's own theme. */
  readonly systemTheme: Source<SystemTheme>;
  readonly window: Required<NativeBridge["window"]>;
  readonly theme: Pick<NativeBridge["theme"], "system" | "remember">;
  readonly dialog: Required<NativeBridge["dialog"]>;
  readonly browser: {
    setViewport(request: BrowserViewportRequest): Promise<BrowserViewportResult>;
    focusView(tabId: string): Promise<void>;
  };
  readonly artifacts: {
    stage(request: StageArtifactRequest): Promise<string | null>;
    release(url: string): Promise<boolean>;
  };
  readonly tray: {
    readonly prefs: Source<TrayPrefs>;
    setPrefs(patch: Partial<TrayPrefs>): Promise<TrayPrefs>;
  };
  readonly update: {
    readonly state: Source<UpdateState>;
    check(): Promise<void>;
    download(expectedRevision: number): Promise<void>;
    cancelDownload(): Promise<void>;
    install(expectedRevision: number): Promise<void>;
  };
  readonly files: NativeBridge["files"];
  readonly fonts: NativeBridge["fonts"];
  readonly ide: NativeBridge["ide"];
  readonly shell: NativeBridge["shell"];
  readonly app: Required<NativeBridge["app"]>;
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
      tray,
      update,
      files,
      fonts,
      ide,
      shell,
      app: appBridge,
      storage,
    } = state.bridge;
    this.window = {
      updateDirtyDocuments: (dirty) => win.updateDirtyDocuments(dirty),
      onDocumentClose: (listener) => win.onDocumentClose(listener),
      replyDocumentClose: (reply) => win.replyDocumentClose(reply),
      prepareDocumentRemoval: (scope) => win.prepareDocumentRemoval(scope),
      isFocused: () => win.isFocused(),
      onFocusChange: (listener) => win.onFocusChange(listener),
      flashFrame: (flash) => win.flashFrame(flash),
      setTitleBarOverlay: (colors) => win.setTitleBarOverlay(colors),
      openNew: () => (win.openNew ? win.openNew() : Promise.resolve()),
    };
    this.theme = {
      system: () => theme.system(),
      remember: (resolved, baseColor) =>
        baseColor === undefined ? theme.remember(resolved) : theme.remember(resolved, baseColor),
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
      release: (url) => (artifacts?.release ? artifacts.release(url) : Promise.resolve(false)),
    };
    this.tray = {
      prefs: state.trayPrefs,
      setPrefs: (patch) => (tray ? tray.setPrefs(patch) : Promise.resolve(state.trayPrefs.getSnapshot())),
    };
    this.update = {
      state: state.updateState,
      check: () => (update ? update.check() : Promise.resolve()),
      download: (expectedRevision) => (update ? update.download(expectedRevision) : Promise.resolve()),
      cancelDownload: () => (update ? update.cancelDownload() : Promise.resolve()),
      install: (expectedRevision) => (update ? update.install(expectedRevision) : Promise.resolve()),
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
      setLocale: (locale) => (appBridge.setLocale ? appBridge.setLocale(locale) : Promise.resolve()),
      openChromiumLicenses: () =>
        appBridge.openChromiumLicenses ? appBridge.openChromiumLicenses() : Promise.resolve(),
      activity: () => (appBridge.activity ? appBridge.activity() : Promise.resolve(EMPTY_ACTIVITY_COUNTS)),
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
      claim: (eventKey, visible, flash) => bridge.notifications.claim(eventKey, visible, flash),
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
