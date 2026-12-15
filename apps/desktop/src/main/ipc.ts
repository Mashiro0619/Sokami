// The ipcMain handlers behind window.sokami: the sender check, the argument schemas, and what each channel does.

import { mkdir, writeFile } from "node:fs/promises";
import type {
  BrowserWindow,
  Dialog,
  IpcMain,
  IpcMainInvokeEvent,
  NativeTheme,
  Session,
  Shell,
  WebContents,
} from "electron";
import { z } from "zod";
import {
  type AppLocale,
  type BrowserViewportRequest,
  type BrowserViewportResult,
  type ChangeHomeOptions,
  type ExternalIde,
  HOST_PORT_CHANNEL,
  type HomeTargetInspection,
  type HostStatus,
  type IpcInvoke,
  type NativeActivityCounts,
  type NativePaths,
  type OpenInIdeRequest,
  type RelaunchOptions,
  type SystemFont,
  type Theme,
  type ThemeBaseColor,
  type TrayPrefs,
  type UpdateState,
} from "../shared/ipc.ts";
import { isFullAbsolutePath, WINDOWS_RESERVED_DEVICE_RE } from "./data-root.ts";
import type { MainLog } from "./log.ts";
import type { NotificationController } from "./notifications.ts";
import { isOwnOrigin, type PageOrigin } from "./security.ts";
import { text } from "./strings.ts";
import { TITLE_BAR_HEIGHT } from "./window.ts";
import type { DocumentCloseCoordinator } from "./working-copies.ts";

const none = z.tuple([]);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be #rrggbb");
const theme = z.enum(["light", "dark"]);
const themeBaseColor = z.enum(["neutral", "stone", "zinc", "mauve", "olive", "mist", "taupe"]);
const appLocale = z.enum(["zh-CN", "en-US"]);
const closeBehavior = z.enum(["when_busy", "tray", "quit"]);
const revision = z.number().int().min(1).max(1_000_000_000);

const externalUrl = z
  .string()
  .max(2048)
  .superRefine((value, context) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      context.addIssue({ code: "custom", message: "must be a URL" });
      return;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      context.addIssue({ code: "custom", message: "protocol must be http: or https:" });
    }
    if (parsed.username !== "" || parsed.password !== "") {
      context.addIssue({ code: "custom", message: "must not carry a user name or password" });
    }
  });

const absolutePath = z
  .string()
  .min(1)
  .max(32767)
  .refine((value) => !value.includes("\0"), "must not contain NUL")
  .refine((value) => isFullAbsolutePath(value), "must be an absolute path");

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const safeSaveFilename = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => value.trim() !== "", "must not be empty")
  .refine((value) => !hasAsciiControlChar(value), "must not contain control characters")
  .refine((value) => !/[\\/:]/.test(value), "must be a bare filename without path separators or drive colon")
  .refine((value) => value !== "." && value !== "..", "must not be a relative path segment")
  .refine(
    (value) => !WINDOWS_RESERVED_DEVICE_RE.test(value.replace(/[. ]+$/u, "")),
    "must not use a reserved Windows device name",
  );

const dialogFileFilters = z
  .array(
    z.strictObject({
      name: z.string().min(1).max(100),
      extensions: z.array(z.string().min(1).max(16)).min(1).max(16),
    }),
  )
  .max(16);

/** One tuple schema per channel: it describes every argument, so an extra argument fails. */
export const ipcSchemas = {
  "sokami:profile-patch": none,
  "sokami:startup-failure": z.tuple([
    z.strictObject({ reason: z.string().min(1).max(500), details: z.string().max(65536) }),
  ]),
  "sokami:host:connect": none,
  "sokami:host:status": none,
  "sokami:host:restart": none,
  "sokami:host:force-restart": z.union([
    none,
    z.tuple([z.strictObject({ disablePlugins: z.boolean().exactOptional() })]),
  ]),
  "sokami:app:relaunch": z.union([none, z.tuple([z.strictObject({ safeMode: z.boolean().exactOptional() })])]),
  "sokami:app:set-locale": z.tuple([appLocale]),
  "sokami:app:open-chromium-licenses": none,
  "sokami:app:activity": none,
  "sokami:documents:dirty": z.tuple([z.boolean()]),
  "sokami:documents:reply": z.tuple([
    z.strictObject({ id: z.uuid(), ok: z.boolean(), paths: z.array(z.string().max(32768)).max(10000) }),
  ]),
  "sokami:documents:remove": z.tuple([
    z.union([
      z.strictObject({ projectId: z.string().min(1).max(256) }),
      z.strictObject({ sessionId: z.string().min(1).max(256), saveOnly: z.literal(true).exactOptional() }),
    ]),
  ]),
  "sokami:window:is-focused": none,
  "sokami:window:flash-frame": z.tuple([z.boolean()]),
  "sokami:window:set-title-bar-overlay": z.tuple([z.strictObject({ color, symbolColor: color })]),
  "sokami:window:open-new": none,
  "sokami:tray:get-prefs": none,
  "sokami:tray:set-prefs": z.tuple([
    z.strictObject({
      closeBehavior: closeBehavior.exactOptional(),
      alwaysShow: z.boolean().exactOptional(),
    }),
  ]),
  "sokami:update:get-state": none,
  "sokami:update:check": none,
  "sokami:update:download": z.tuple([revision]),
  "sokami:update:cancel-download": none,
  "sokami:update:install": z.tuple([revision]),
  "sokami:theme:system": none,
  "sokami:theme:remember": z.union([z.tuple([theme]), z.tuple([theme, themeBaseColor])]),
  "sokami:fonts:list": none,
  "sokami:ide:detect": z.union([z.tuple([]), z.tuple([z.strictObject({ refresh: z.boolean().exactOptional() })])]),
  "sokami:ide:open": z.tuple([
    z.strictObject({
      ideId: z.string().min(1).max(128),
      path: absolutePath,
      file: absolutePath.exactOptional(),
      line: z.number().int().min(1).max(10_000_000).exactOptional(),
      column: z.number().int().min(1).max(10_000_000).exactOptional(),
      customCommand: z
        .string()
        .max(1024)
        .refine((value) => !value.includes("\0"), "must not contain NUL")
        .exactOptional(),
    }),
  ]),
  "sokami:dialog:pick-folder": z.tuple([z.strictObject({ title: z.string().min(1).max(200) })]),
  "sokami:dialog:pick-files": z.tuple([
    z.strictObject({
      title: z.string().min(1).max(200),
      multiple: z.boolean().exactOptional(),
      filters: dialogFileFilters.exactOptional(),
    }),
  ]),
  "sokami:dialog:save-text-file": z.tuple([
    z.strictObject({
      title: z.string().min(1).max(200),
      defaultPath: safeSaveFilename.exactOptional(),
      content: z.string().max(20 * 1024 * 1024),
      createOnly: z.boolean().exactOptional(),
      filters: dialogFileFilters.exactOptional(),
    }),
  ]),
  "sokami:dialog:save-binary-file": z.tuple([
    z.strictObject({
      title: z.string().min(1).max(200),
      defaultPath: safeSaveFilename.exactOptional(),
      dataBase64: z
        .base64()
        .min(1)
        .max(32 * 1024 * 1024),
      filters: dialogFileFilters.exactOptional(),
    }),
  ]),
  "sokami:browser:set-viewport": z.tuple([
    z.strictObject({
      tabId: z.string().min(1).max(64).nullable(),
      bounds: z
        .strictObject({
          x: z.number().min(-100_000).max(100_000),
          y: z.number().min(-100_000).max(100_000),
          width: z.number().min(0).max(100_000),
          height: z.number().min(0).max(100_000),
        })
        .exactOptional(),
      visible: z.boolean(),
      captureSnapshot: z.boolean().exactOptional(),
    }),
  ]),
  "sokami:browser:focus-view": z.tuple([z.string().min(1).max(64)]),
  "sokami:artifact:stage": z.tuple([
    z.strictObject({
      html: z.string().max(4 * 1024 * 1024),
      kind: z.enum(["html", "svg"]),
      allowExternal: z.boolean().exactOptional(),
    }),
  ]),
  "sokami:artifact:release": z.tuple([z.string().min(1).max(256)]),
  "sokami:notification:claim": z.tuple([z.string().min(1).max(160), z.boolean(), z.boolean()]),
  "sokami:notification:show": z.tuple([
    z.strictObject({
      tag: z.string().min(1).max(160),
      title: z.string().min(1).max(200),
      body: z.string().max(600),
      silent: z.boolean().exactOptional(),
      sessionId: z.string().max(100).exactOptional(),
    }),
  ]),
  "sokami:shell:open-external": z.tuple([externalUrl]),
  "sokami:shell:show-item-in-folder": z.tuple([absolutePath]),
  "sokami:shell:open-folder": z.tuple([z.enum(["root", "data", "logs", "plugins"])]),
  "sokami:storage:inspect-target": z.tuple([absolutePath]),
  "sokami:storage:change-home": z.tuple([
    z.strictObject({
      target: absolutePath,
      mode: z.enum(["migrate", "switch"]),
      removeOld: z.boolean().exactOptional(),
    }),
  ]),
  "sokami:paths": none,
} satisfies { [C in keyof IpcInvoke]: z.ZodType<IpcInvoke[C]["args"]> };

/** Where an argument broke which rule. Never carries the argument's value. */
export interface IpcIssue {
  path: string;
  message: string;
}

/** Checks the arguments of one call. On success they are returned as received, without conversion. */
export function checkArgs<C extends keyof IpcInvoke>(
  channel: C,
  args: readonly unknown[],
): { ok: true; args: IpcInvoke[C]["args"] } | { ok: false; issues: IpcIssue[] } {
  const schema: z.ZodType<unknown[]> = ipcSchemas[channel];
  const parsed = schema.safeParse(args);
  // The table above ties each channel's schema to its argument tuple; the compiler cannot follow that through `C`.
  if (parsed.success) return { ok: true, args: parsed.data as IpcInvoke[C]["args"] };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({ path: issue.path.join(".") || "(args)", message: issue.message })),
  };
}

/** The parts of a `WebFrameMain` that identify it. */
export interface FrameIdentity {
  readonly processId: number;
  readonly routingId: number;
  readonly url: string;
}

/** Whether a call comes from the main frame of the window's page, loaded from the page's own origin. */
export function isTrustedSender(
  frame: FrameIdentity | null,
  mainFrame: FrameIdentity,
  origins: readonly PageOrigin[],
): boolean {
  if (frame === null) return false;
  if (frame.processId !== mainFrame.processId || frame.routingId !== mainFrame.routingId) return false;
  return isOwnOrigin(frame.url, origins);
}

type Handler<C extends keyof IpcInvoke> = (
  event: IpcMainInvokeEvent,
  ...args: IpcInvoke[C]["args"]
) => IpcInvoke[C]["result"] | Promise<IpcInvoke[C]["result"]>;

/** What the handlers act on. Everything Electron is handed in, so this module loads without it. */
export interface IpcOptions {
  documents: Pick<DocumentCloseCoordinator, "setDirty" | "acknowledge" | "prepare">;
  ipcMain: Pick<IpcMain, "handle">;
  dialog: Pick<Dialog, "showOpenDialog"> & Partial<Pick<Dialog, "showSaveDialog" | "showMessageBox">>;
  shell: Pick<Shell, "openExternal" | "showItemInFolder" | "openPath">;
  nativeTheme: Pick<NativeTheme, "shouldUseDarkColors">;
  notifications?: Pick<NotificationController, "claim" | "show">;
  browser?: {
    setViewport(window: BrowserWindow, request: BrowserViewportRequest): Promise<BrowserViewportResult>;
    focusView(window: BrowserWindow, tabId: string): void;
  };
  /** Rejects IPC senders running inside isolated built-in browser partitions (dev-mode defense-in-depth). */
  isIsolatedBrowserSession?(target: Session): boolean;
  /** Optional `sokami-artifact://` protocol stager for sandboxed HTML/SVG previews. */
  stageArtifact?(request: {
    readonly html: string;
    readonly kind: "html" | "svg";
    readonly allowExternal?: boolean;
  }): string;
  /** Releases a previously staged `sokami-artifact://` URL from main-process memory. */
  releaseArtifact?(url: string): boolean;
  log: MainLog;
  origins: readonly PageOrigin[];
  /** `BrowserWindow.fromWebContents`. */
  windowOf(sender: WebContents): BrowserWindow | null;
  /** The `desktop` section of the user patch; `undefined` in a run where the patch could not be read. */
  desktopPatch: unknown;
  patchReadable: boolean;
  host: {
    status(): HostStatus;
    restart(): Promise<void>;
    forceRestart(options?: { readonly disablePlugins?: boolean }): Promise<void>;
    connect(deliver: (port: Electron.MessagePortMain) => void): void;
  };
  /** Relaunches the desktop application (optional when omitted in unit tests). */
  relaunchApp?(options?: RelaunchOptions): Promise<void> | void;
  /** Opens a new desktop window sharing the same Host process. */
  openNewWindow?(): Promise<void> | void;
  /** Persists and applies the main-process UI locale. */
  setLocale?(locale: AppLocale): void;
  /** Opens Electron's bundled `LICENSES.chromium.html` in the default browser. */
  openChromiumLicenses?(): Promise<void>;
  /** Returns current aggregated background activity counts. */
  getActivity?(): NativeActivityCounts;
  /** System tray & close-behavior preferences controller. */
  tray?: {
    getPrefs(): TrayPrefs;
    setPrefs(patch: Partial<TrayPrefs>): TrayPrefs;
  };
  /** Three-target desktop updater controller. */
  update?: {
    getState(): UpdateState;
    check(): Promise<void>;
    download(expectedRevision: number): Promise<void>;
    cancelDownload(): Promise<void>;
    install(expectedRevision: number): Promise<void>;
  };
  /** Stores the resolved theme in window-state.json; throws when the file cannot be written. */
  rememberTheme(resolved: Theme, baseColor?: ThemeBaseColor): void;
  /** Enumerates font families installed on the OS. */
  listFonts(): readonly SystemFont[] | Promise<readonly SystemFont[]>;
  /** Detects installed external IDEs and opens directories or files in them. */
  ide: {
    detect(options?: { readonly refresh?: boolean }): readonly ExternalIde[] | Promise<readonly ExternalIde[]>;
    open(request: OpenInIdeRequest): Promise<void>;
  };
  paths: NativePaths;
  storage: {
    inspectTarget(target: string): HomeTargetInspection;
    changeHome(options: ChangeHomeOptions, window: BrowserWindow): Promise<boolean>;
  };
}

/** Registers every handler of the preload interface. */
export function registerIpc(options: IpcOptions): void {
  const { ipcMain, dialog, shell, nativeTheme, log, origins, host, paths } = options;
  const openDialogs = new WeakMap<
    BrowserWindow,
    | { kind: "folder"; promise: Promise<string | null> }
    | { kind: "files"; promise: Promise<string[]> }
    | { kind: "save"; promise: Promise<string | null> }
    | { kind: "confirm"; promise: Promise<boolean> }
  >();
  const approvedCustomCommands = new Set<string>();

  /** The one wrapper every handler goes through: sender, then arguments, then the handler. */
  function handle<C extends keyof IpcInvoke>(channel: C, handler: Handler<C>): void {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (
        options.isIsolatedBrowserSession?.(event.sender.session) === true ||
        !isTrustedSender(event.senderFrame, event.sender.mainFrame, origins)
      ) {
        log.warn("ipc", "ipc rejected", { channel, reason: "sender" });
        throw new Error(`${channel}: rejected`);
      }
      const checked = checkArgs(channel, args);
      if (!checked.ok) {
        log.warn("ipc", "ipc rejected", { channel, reason: "params", issues: checked.issues });
        throw new Error(`${channel}: invalid arguments`);
      }
      return handler(event, ...checked.args);
    });
  }

  /** The window the call acts on is the caller's own; the page cannot name another one. */
  function windowOf(event: IpcMainInvokeEvent): BrowserWindow {
    const window = options.windowOf(event.sender);
    if (window === null) throw new Error("the calling window no longer exists");
    return window;
  }

  handle("sokami:profile-patch", () => {
    if (!options.patchReadable) throw new Error("profile.patch.json could not be read");
    return options.desktopPatch;
  });
  handle("sokami:startup-failure", (_event, report) => {
    log.error("window", "renderer startup failed", { reason: report.reason, details: report.details });
    return undefined;
  });

  handle("sokami:host:connect", (event) => {
    const sender = event.sender;
    // Neither end is started or listened to here: the port is only passed on.
    host.connect((port) => sender.postMessage(HOST_PORT_CHANNEL, null, [port]));
    return undefined;
  });
  handle("sokami:host:status", () => host.status());
  handle("sokami:host:restart", async () => {
    await host.restart();
    return undefined;
  });

  handle("sokami:host:force-restart", async (_event, restartOptions) => {
    await host.forceRestart(restartOptions);
    return undefined;
  });
  handle("sokami:app:relaunch", async (_event, relaunchOptions) => {
    await options.relaunchApp?.(relaunchOptions);
    return undefined;
  });
  handle("sokami:app:set-locale", (_event, locale) => {
    options.setLocale?.(locale);
    return undefined;
  });
  handle("sokami:app:open-chromium-licenses", async () => {
    await options.openChromiumLicenses?.();
    return undefined;
  });
  handle("sokami:app:activity", () => {
    return (
      options.getActivity?.() ?? {
        total: 0,
        runningTurns: 0,
        backgroundJobs: 0,
        runningTerminals: 0,
        pluginInstalls: 0,
        downloadingUpdate: false,
      }
    );
  });

  handle("sokami:documents:dirty", (event, dirty) => {
    options.documents.setDirty(windowOf(event).id, dirty);
    return undefined;
  });
  handle("sokami:documents:reply", (event, reply) => {
    options.documents.acknowledge(windowOf(event).id, reply);
    return undefined;
  });
  handle("sokami:documents:remove", (event, scope) => {
    windowOf(event);
    return options.documents.prepare(undefined, scope);
  });
  handle("sokami:window:is-focused", (event) => windowOf(event).isFocused());
  handle("sokami:window:flash-frame", (event, flash) => {
    windowOf(event).flashFrame(flash);
    return undefined;
  });
  handle("sokami:window:set-title-bar-overlay", (event, colors) => {
    const win = windowOf(event);
    if (typeof win.setTitleBarOverlay === "function") {
      try {
        win.setTitleBarOverlay({
          color: colors.color,
          symbolColor: colors.symbolColor,
          height: TITLE_BAR_HEIGHT,
        });
      } catch {
        // Linux windows without Window Controls Overlay expose the method but reject calls when overlay is inactive.
      }
    }
    return undefined;
  });
  handle("sokami:window:open-new", async () => {
    await options.openNewWindow?.();
    return undefined;
  });

  handle("sokami:tray:get-prefs", (): TrayPrefs => {
    return options.tray?.getPrefs() ?? { closeBehavior: "when_busy", alwaysShow: false };
  });
  handle("sokami:tray:set-prefs", (_event, patch): TrayPrefs => {
    if (options.tray === undefined) {
      return {
        closeBehavior: patch.closeBehavior ?? "when_busy",
        alwaysShow: patch.alwaysShow ?? false,
      };
    }
    return options.tray.setPrefs(patch);
  });

  handle("sokami:update:get-state", (): UpdateState => {
    return (
      options.update?.getState() ?? {
        status: "unsupported",
        reason: "unpackaged",
        installMode: "unpackaged",
      }
    );
  });
  handle("sokami:update:check", async () => {
    await options.update?.check();
    return undefined;
  });
  handle("sokami:update:download", async (_event, expectedRevision) => {
    await options.update?.download(expectedRevision);
    return undefined;
  });
  handle("sokami:update:cancel-download", async () => {
    await options.update?.cancelDownload();
    return undefined;
  });
  handle("sokami:update:install", async (_event, expectedRevision) => {
    await options.update?.install(expectedRevision);
    return undefined;
  });

  handle("sokami:theme:system", () => (nativeTheme.shouldUseDarkColors ? "dark" : "light"));
  handle("sokami:theme:remember", (_event, resolved, baseColor) => {
    options.rememberTheme(resolved, baseColor);
    return undefined;
  });
  handle("sokami:fonts:list", () => options.listFonts());
  handle("sokami:ide:detect", (_event, detectOptions) => options.ide.detect(detectOptions));
  handle("sokami:ide:open", async (event, request) => {
    if (request.ideId === "custom") {
      const cmd = (request.customCommand ?? "").trim();
      // Reject CR/LF and Unicode BiDi control characters in custom IDE templates so confirmation text cannot be spoofed (F-P3-08).
      if (/[\r\n\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/.test(cmd)) {
        throw new Error("sokami.ide.invalid_custom_command");
      }
      if (cmd !== "" && !approvedCustomCommands.has(cmd)) {
        if (dialog.showMessageBox === undefined) {
          throw new Error("sokami.ide.invalid_custom_command");
        }
        const window = windowOf(event);
        if (openDialogs.get(window) !== undefined) return undefined;
        const pending = dialog
          .showMessageBox(window, {
            type: "warning",
            title: text("customIde.title"),
            message: text("customIde.message"),
            detail: text("customIde.detail", { command: cmd, target: request.file ?? request.path }),
            buttons: [text("customIde.cancel"), text("customIde.confirm")],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          })
          .then((result) => result.response === 1)
          .finally(() => openDialogs.delete(window));
        openDialogs.set(window, { kind: "confirm", promise: pending });
        const confirmed = await pending;
        if (!confirmed) return undefined;
        approvedCustomCommands.add(cmd);
      }
    }
    await options.ide.open(request);
    return undefined;
  });

  handle("sokami:dialog:pick-folder", (event, pick) => {
    const window = windowOf(event);
    const open = openDialogs.get(window);
    if (open !== undefined) return open.kind === "folder" ? open.promise : Promise.resolve(null);
    const pending = dialog
      .showOpenDialog(window, { title: pick.title, properties: ["openDirectory"] })
      .then((result) => (result.canceled ? null : (result.filePaths[0] ?? null)))
      .finally(() => openDialogs.delete(window));
    openDialogs.set(window, { kind: "folder", promise: pending });
    return pending;
  });

  handle("sokami:dialog:pick-files", (event, pick) => {
    const window = windowOf(event);
    const open = openDialogs.get(window);
    if (open !== undefined) return open.kind === "files" ? open.promise : Promise.resolve([]);
    const properties: ("openFile" | "multiSelections")[] =
      pick.multiple === false ? ["openFile"] : ["openFile", "multiSelections"];
    const pending = dialog
      .showOpenDialog(window, {
        title: pick.title,
        properties,
        ...(pick.filters !== undefined
          ? { filters: pick.filters.map((f) => ({ name: f.name, extensions: [...f.extensions] })) }
          : {}),
      })
      .then((result) => (result.canceled ? [] : result.filePaths))
      .finally(() => openDialogs.delete(window));
    openDialogs.set(window, { kind: "files", promise: pending });
    return pending;
  });

  handle("sokami:dialog:save-text-file", (event, save) => {
    if (dialog.showSaveDialog === undefined) return Promise.resolve(null);
    const window = windowOf(event);
    const open = openDialogs.get(window);
    if (open !== undefined) return Promise.resolve(null);
    const pending = dialog
      .showSaveDialog(window, {
        title: save.title,
        ...(save.defaultPath !== undefined ? { defaultPath: save.defaultPath } : {}),
        ...(save.filters !== undefined
          ? { filters: save.filters.map((f) => ({ name: f.name, extensions: [...f.extensions] })) }
          : {}),
      })
      .then(async (result) => {
        if (result.canceled || result.filePath === undefined || result.filePath === "") return null;
        await writeFile(result.filePath, save.content, { encoding: "utf8", flag: save.createOnly ? "wx" : "w" });
        return result.filePath;
      })
      .finally(() => openDialogs.delete(window));
    openDialogs.set(window, { kind: "save", promise: pending });
    return pending;
  });

  handle("sokami:dialog:save-binary-file", (event, save) => {
    if (dialog.showSaveDialog === undefined) return Promise.resolve(null);
    const window = windowOf(event);
    const open = openDialogs.get(window);
    if (open !== undefined) return Promise.resolve(null);
    const pending = dialog
      .showSaveDialog(window, {
        title: save.title,
        ...(save.defaultPath !== undefined ? { defaultPath: save.defaultPath } : {}),
        ...(save.filters !== undefined
          ? { filters: save.filters.map((f) => ({ name: f.name, extensions: [...f.extensions] })) }
          : {}),
      })
      .then(async (result) => {
        if (result.canceled || result.filePath === undefined || result.filePath === "") return null;
        await writeFile(result.filePath, Buffer.from(save.dataBase64, "base64"));
        return result.filePath;
      })
      .finally(() => openDialogs.delete(window));
    openDialogs.set(window, { kind: "save", promise: pending });
    return pending;
  });

  handle("sokami:browser:set-viewport", (event, request) => {
    if (options.browser === undefined) return Promise.resolve({});
    return options.browser.setViewport(windowOf(event), request);
  });

  handle("sokami:browser:focus-view", (event, tabId) => {
    options.browser?.focusView(windowOf(event), tabId);
    return undefined;
  });

  handle("sokami:artifact:stage", (_event, request) => {
    return options.stageArtifact ? options.stageArtifact(request) : null;
  });

  handle("sokami:artifact:release", (_event, url) => {
    return options.releaseArtifact ? options.releaseArtifact(url) : false;
  });

  handle("sokami:notification:claim", (event, eventKey, visible, flash) => {
    return options.notifications?.claim(windowOf(event), eventKey, visible, flash) ?? false;
  });
  handle("sokami:notification:show", (_event, payload) => {
    return options.notifications?.show(payload) ?? false;
  });

  handle("sokami:shell:open-external", async (_event, url) => {
    // What is handed over is the parsed address, not the text the page sent.
    await shell.openExternal(new URL(url).href);
    return undefined;
  });
  handle("sokami:shell:show-item-in-folder", (_event, path) => {
    shell.showItemInFolder(path);
    return undefined;
  });
  handle("sokami:shell:open-folder", async (_event, which) => {
    if (which === "plugins") {
      await mkdir(paths.plugins, { recursive: true });
    }
    const failure = await shell.openPath(paths[which]);
    if (failure !== "") throw new Error(failure);
    return undefined;
  });
  handle("sokami:storage:inspect-target", (_event, target) => options.storage.inspectTarget(target));
  handle("sokami:storage:change-home", (event, change) => options.storage.changeHome(change, windowOf(event)));
  handle("sokami:paths", () => ({
    root: paths.root,
    data: paths.data,
    logs: paths.logs,
    plugins: paths.plugins,
    source: paths.source,
  }));
}
