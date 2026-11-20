// NativeService: ctx.native. Forwards to the preload bridge and fans the two change events out to plugin listeners.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { Source } from "@sokami/store";

/** Light or dark. */
export type SystemTheme = "light" | "dark";

/** The system capabilities the preload exposes; implemented by `apps/desktop`. */
export interface NativeBridge {
  window: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
    isMaximized(): Promise<boolean>;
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
  /** Resolves to `null` when the user cancels. */
  dialog: { pickFolder(options: { title: string }): Promise<string | null> };
  shell: {
    openExternal(url: string): Promise<void>;
    showItemInFolder(path: string): Promise<void>;
    openFolder(which: "data" | "logs"): Promise<void>;
  };
  paths(): Promise<{ data: string; logs: string }>;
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
}

/** `ctx.native`. */
export class NativeService extends Service {
  /** The application version; constant for the run. */
  readonly appVersion: string;
  /** Whether this window is maximized right now. */
  readonly maximized: Source<boolean>;
  /** Whether the system is light or dark right now; not the application's own theme. */
  readonly systemTheme: Source<SystemTheme>;
  readonly dialog: NativeBridge["dialog"];
  readonly shell: NativeBridge["shell"];
  private readonly state: NativeState;

  constructor(ctx: Context, state: NativeState) {
    super(ctx, "native");
    this.state = state;
    this.appVersion = state.appVersion;
    this.maximized = state.maximized;
    this.systemTheme = state.systemTheme;
    const { dialog, shell } = state.bridge;
    this.dialog = { pickFolder: (options) => dialog.pickFolder(options) };
    this.shell = {
      openExternal: (url) => shell.openExternal(url),
      showItemInFolder: (path) => shell.showItemInFolder(path),
      openFolder: (which) => shell.openFolder(which),
    };
  }

  /** Window control. A getter so that a listener registration belongs to the plugin that reads it. */
  get window(): NativeBridge["window"] {
    // Inside a getter `this.ctx` is the caller's context.
    const ctx = this.ctx;
    const { bridge, maximizedListeners } = this.state;
    return {
      minimize: () => bridge.window.minimize(),
      toggleMaximize: () => bridge.window.toggleMaximize(),
      close: () => bridge.window.close(),
      isMaximized: () => bridge.window.isMaximized(),
      setTitleBarOverlay: (colors) => bridge.window.setTitleBarOverlay(colors),
      onMaximizedChange: (listener) => register(ctx, maximizedListeners, listener),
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

  /** The data and log directories, for display. */
  paths(): Promise<{ data: string; logs: string }> {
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
