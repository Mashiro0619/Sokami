// The one window: its options, the title bar colours, the application menu, and keeping window-state.json current.

import { existsSync } from "node:fs";
import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  ContextMenuParams,
  MenuItemConstructorOptions,
} from "electron";
import { type AppLocale, BOOT_ARGUMENT, type Theme, type ThemeBaseColor } from "../shared/ipc.ts";
import type { MainLog } from "./log.ts";
import { text } from "./strings.ts";
import { MIN_HEIGHT, MIN_WIDTH, type Rect, type WindowState, writeWindowState } from "./window-state.ts";

/** Height of the title bar in pixels; the desktop plugin `shell` draws its bar at the same height. */
export const TITLE_BAR_HEIGHT = 32;

/** How long the window must stay still before its bounds are written to disk. */
export const WINDOW_STATE_SAVE_DELAY_MS = 500;

/**
 * Window background and caption button colours per theme. A copy of the `--sidebar` and `--sidebar-foreground`
 * tokens of `@sokami/ui-desktop`: the main process cannot read CSS variables. A test compares the two.
 */
export const WINDOW_COLORS: Record<Theme, { background: string; symbol: string }> = {
  light: { background: "#fafafa", symbol: "#0a0a0a" },
  dark: { background: "#171717", symbol: "#fafafa" },
};

export interface WindowOptionsInput {
  bounds: Rect;
  theme: Theme;
  appVersion: string;
  packaged: boolean;
  /** Absolute path of the built preload script. */
  preload: string;
  /** Absolute path of the icon used when running unpackaged; omitted in packaged builds to use the executable icon. */
  icon?: string;
  /** Initial neutral base color palette forwarded synchronously to the preload script. */
  baseColor?: ThemeBaseColor;
  /** Initial UI locale forwarded synchronously to the preload script. */
  locale?: AppLocale;
  /** Whether external plugins are disabled for this run. */
  safeMode?: boolean;
  /** Whether at least one enabled external plugin exists in `<root>/plugins/registry.json`. */
  hasExternalPlugins?: boolean;
}

/** The options every window is created with. Each `webPreferences` entry is written out, defaults included. */
export function windowOptions(input: WindowOptionsInput): BrowserWindowConstructorOptions {
  const colors = WINDOW_COLORS[input.theme];
  return {
    ...input.bounds,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    backgroundColor: colors.background,
    titleBarStyle: "hidden",
    titleBarOverlay: { color: colors.background, symbolColor: colors.symbol, height: TITLE_BAR_HEIGHT },
    title: "Sokami",
    ...(!input.packaged && input.icon !== undefined ? { icon: input.icon } : {}),
    autoHideMenuBar: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      devTools: !input.packaged,
      preload: input.preload,
      // Separate arguments, not one JSON value: Windows rewrites quotes in command-line arguments.
      additionalArguments: [
        `${BOOT_ARGUMENT.appVersion}${input.appVersion}`,
        `${BOOT_ARGUMENT.theme}${input.theme}`,
        ...(input.baseColor !== undefined && input.baseColor !== "neutral"
          ? [`${BOOT_ARGUMENT.baseColor}${input.baseColor}`]
          : []),
        ...(input.locale !== undefined ? [`${BOOT_ARGUMENT.locale}${input.locale}`] : []),
        ...(input.safeMode === true ? [BOOT_ARGUMENT.safeMode] : []),
        ...(input.hasExternalPlugins === true ? [BOOT_ARGUMENT.hasExternalPlugins] : []),
      ],
    },
  };
}

/** The application menu. The menu bar is never visible; the menu exists only for its accelerators. */
export function menuTemplate(packaged: boolean): MenuItemConstructorOptions[] {
  const edit: MenuItemConstructorOptions = {
    label: "Edit",
    submenu: [
      { role: "undo", accelerator: "CommandOrControl+Z" },
      { role: "redo", accelerator: "CommandOrControl+Y" },
      { role: "redo", accelerator: "CommandOrControl+Shift+Z" },
      { role: "cut", accelerator: "CommandOrControl+X" },
      { role: "copy", accelerator: "CommandOrControl+C" },
      { role: "paste", accelerator: "CommandOrControl+V" },
      { role: "selectAll", accelerator: "CommandOrControl+A" },
    ],
  };
  if (packaged) return [edit];
  return [
    edit,
    {
      label: "Develop",
      submenu: [
        { role: "reload", accelerator: "CommandOrControl+R" },
        { role: "forceReload", accelerator: "CommandOrControl+Shift+R" },
        { role: "toggleDevTools", accelerator: "CommandOrControl+Shift+I" },
        { role: "toggleDevTools", accelerator: "F12" },
      ],
    },
  ];
}

/** Builds a localized native context menu for editable controls or selected text; returns `null` elsewhere. */
export function buildContextMenuTemplate(
  params: Pick<ContextMenuParams, "isEditable" | "selectionText"> & {
    readonly editFlags: Pick<
      ContextMenuParams["editFlags"],
      "canUndo" | "canRedo" | "canCut" | "canCopy" | "canPaste" | "canSelectAll"
    >;
  },
): MenuItemConstructorOptions[] | null {
  if (params.isEditable) {
    return [
      { role: "undo", label: text("context.undo"), enabled: params.editFlags.canUndo },
      { role: "redo", label: text("context.redo"), enabled: params.editFlags.canRedo },
      { type: "separator" },
      { role: "cut", label: text("context.cut"), enabled: params.editFlags.canCut },
      { role: "copy", label: text("context.copy"), enabled: params.editFlags.canCopy },
      { role: "paste", label: text("context.paste"), enabled: params.editFlags.canPaste },
      { type: "separator" },
      { role: "selectAll", label: text("context.selectAll"), enabled: params.editFlags.canSelectAll },
    ];
  }
  if (params.selectionText !== "") {
    return [{ role: "copy", label: text("context.copy"), enabled: params.editFlags.canCopy }];
  }
  return null;
}

/** Resolves `app.relaunch()` options, preserving Portable wrapper execPath and optionally toggling `--safe-mode`. */
export function resolveRelaunchOptions(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
  options?: { readonly safeMode?: boolean; readonly argv?: readonly string[] },
): { execPath?: string; args?: string[] } {
  const portable = env.PORTABLE_EXECUTABLE_FILE?.trim();
  const base: { execPath?: string; args?: string[] } =
    portable !== undefined && portable !== "" && fileExists(portable) ? { execPath: portable } : {};
  const rawArgs = (options?.argv ?? process.argv).slice(1);
  const hasSafeFlag = rawArgs.some((arg) => arg === "--safe-mode" || arg === "--disable-plugins");
  if (options?.safeMode !== undefined || hasSafeFlag) {
    const filtered = rawArgs.filter((arg) => arg !== "--safe-mode" && arg !== "--disable-plugins");
    if (options?.safeMode === true) filtered.push("--safe-mode");
    base.args = filtered;
  }
  return base;
}

/** How many times `applyBounds` adjusts a window before it accepts what it got. */
const BOUNDS_ATTEMPTS = 4;

/**
 * Makes a new window have exactly `want`. A window with a hidden title bar comes out a few pixels larger than
 * asked for when the display is scaled (measured at 125%: 1000 x 700 becomes 1006 x 707), and `setBounds` is off
 * by a smaller amount; saved as they are, the bounds would grow with every start. Each attempt asks for the
 * target moved by the last error. Stops quietly when a minimum size or the screen keeps the window from `want`.
 */
export function applyBounds(window: Pick<BrowserWindow, "getBounds" | "setBounds">, want: Rect): void {
  let target = want;
  for (let attempt = 0; attempt < BOUNDS_ATTEMPTS; attempt += 1) {
    const got = window.getBounds();
    const error = {
      x: got.x - want.x,
      y: got.y - want.y,
      width: got.width - want.width,
      height: got.height - want.height,
    };
    if (error.x === 0 && error.y === 0 && error.width === 0 && error.height === 0) return;
    target = {
      x: target.x - error.x,
      y: target.y - error.y,
      width: target.width - error.width,
      height: target.height - error.height,
    };
    window.setBounds(target);
  }
}

/** The part of a `BrowserWindow` the state keeper uses. */
export type TrackedWindow = Pick<BrowserWindow, "getNormalBounds" | "isMaximized"> & {
  on(event: "resize" | "move" | "maximize" | "unmaximize" | "close", listener: () => void): unknown;
  off?(event: "resize" | "move" | "maximize" | "unmaximize" | "close", listener: () => void): unknown;
};

export interface WindowStateKeeperOptions {
  path: string;
  initial: WindowState;
  log: MainLog;
  /** Replaces the file as a whole; throws when it cannot. */
  write?: (path: string, state: WindowState) => void;
}

/** Editable non-geometry metadata fields persisted inside `window-state.json`. */
export type WindowStateMetaPatch = Partial<
  Pick<WindowState, "closeBehavior" | "trayAlwaysShow" | "trayNoticeShown" | "locale" | "lastLaunchedVersion">
>;

/** Holds the window state in memory and writes it to window-state.json. */
export interface WindowStateKeeper {
  current(): WindowState;
  /** Follows the window: a delayed write after it moved or resized, an immediate one when it closes. Returns cleanup. */
  track(window: TrackedWindow, options?: { readonly sampleInitial?: boolean }): () => void;
  /** Stores the resolved theme (and optional base color palette) and writes at once when changed. Throws when the write fails. */
  rememberTheme(theme: Theme, baseColor?: ThemeBaseColor): void;
  /** Merges non-geometry preferences (`closeBehavior`, `trayAlwaysShow`, `locale`, etc.) and writes immediately. Returns `false` if disk write failed. */
  updateMeta(patch: WindowStateMetaPatch): boolean;
  /** Stops all further writes (used right before migrating or deleting the old home directory). */
  stop(): void;
  /** Resumes writes if an in-progress home migration failed and fell back to the current home. */
  resume(): void;
}

/** Creates the keeper of the one window's state. After the first read, the copy in memory is the truth. */
export function createWindowStateKeeper(options: WindowStateKeeperOptions): WindowStateKeeper {
  const { path, log } = options;
  const write = options.write ?? writeWindowState;
  let state = options.initial;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function save(): boolean {
    if (stopped) return true;
    clearTimeout(timer);
    timer = undefined;
    try {
      write(path, state);
      return true;
    } catch (error) {
      // Not retried: the next change writes the whole file again.
      log.warn("window", "window state write failed", { error });
      return false;
    }
  }

  return {
    current: () => state,
    track(window, trackOptions) {
      let active = true;
      const sample = (): void => {
        const bounds = window.getNormalBounds();
        state = {
          ...state,
          bounds: {
            x: Math.round(bounds.x),
            y: Math.round(bounds.y),
            width: Math.max(MIN_WIDTH, Math.round(bounds.width)),
            height: Math.max(MIN_HEIGHT, Math.round(bounds.height)),
          },
          maximized: window.isMaximized(),
        };
      };
      const changed = (): void => {
        if (stopped || !active) return;
        sample();
        clearTimeout(timer);
        timer = setTimeout(save, WINDOW_STATE_SAVE_DELAY_MS);
      };
      if (trackOptions?.sampleInitial === true && !stopped) {
        sample();
      }
      const onClose = (): void => {
        if (active) save();
      };
      window.on("resize", changed);
      window.on("move", changed);
      window.on("maximize", changed);
      window.on("unmaximize", changed);
      window.on("close", onClose);
      return () => {
        active = false;
        window.off?.("resize", changed);
        window.off?.("move", changed);
        window.off?.("maximize", changed);
        window.off?.("unmaximize", changed);
        window.off?.("close", onClose);
      };
    },
    rememberTheme(theme, baseColor) {
      const nextBase = baseColor === undefined ? state.baseColor : baseColor === "neutral" ? undefined : baseColor;
      if (theme === state.theme && nextBase === state.baseColor) return;
      const next: WindowState = { ...state, theme };
      if (nextBase === undefined) delete next.baseColor;
      else next.baseColor = nextBase;
      state = next;
      if (!save()) throw new Error("window-state.json could not be written");
    },
    updateMeta(patch) {
      let changed = false;
      const next: WindowState = { ...state };
      for (const key of [
        "closeBehavior",
        "trayAlwaysShow",
        "trayNoticeShown",
        "locale",
        "lastLaunchedVersion",
      ] as const) {
        const value = patch[key];
        if (value !== undefined && next[key] !== value) {
          (next as unknown as Record<string, unknown>)[key] = value;
          changed = true;
        }
      }
      if (!changed) return true;
      state = next;
      return save();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
    },
    resume() {
      stopped = false;
    },
  };
}
