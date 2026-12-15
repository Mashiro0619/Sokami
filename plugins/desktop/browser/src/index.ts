// Desktop plugin `browser`: right workbench panel hosting the isolated built-in WebContentsView browser.

import { type Context, Service } from "@deepseek-ai/cordis";
import type {} from "@sokami/desktop-commands";
import type { ComposerService } from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-native";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type {} from "@sokami/desktop-slots";
import type { BrowserDiagnosticsResult, BrowserSettingsKey, BrowserTabsState } from "@sokami/host-browser/protocol";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { BrowserPanelTab, type BrowserPanelTabDeps } from "./components/browser-panel-tab.tsx";
import { type BrowserSettingsInjected, BrowserSettingsPage } from "./components/browser-settings-page.tsx";
import { isBrowserBlockedError, isBrowserDisconnectedError, isBrowserUnavailableError } from "./errors.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { activePage, createBrowserViewStore } from "./store.ts";

export const BROWSER_TAB_KIND = "browser";
export const BROWSER_TAB_KEY = "main";
export const OPEN_BROWSER_COMMAND = "browser.open";
export const OPEN_BROWSER_URL_COMMAND = "browser.openUrl";
export const BROWSER_AUTO_REVEAL_SETTING = "view.browser.autoReveal";

export interface OpenBrowserUrlArgs {
  readonly url: string;
  readonly newTab?: boolean;
  readonly ephemeral?: boolean;
}

export interface BrowserDesktopServiceContract {
  open(): void;
  openUrl(args: OpenBrowserUrlArgs): Promise<void>;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    browser: BrowserDesktopServiceContract;
  }
}

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.browser.autoReveal": boolean;
  }
}

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "browser.open": undefined;
    "browser.openUrl": OpenBrowserUrlArgs;
  }
}

class BrowserDesktopService extends Service implements BrowserDesktopServiceContract {
  private readonly openImpl: () => void;
  private readonly openUrlImpl: (args: OpenBrowserUrlArgs) => Promise<void>;

  constructor(ctx: Context, openImpl: () => void, openUrlImpl: (args: OpenBrowserUrlArgs) => Promise<void>) {
    super(ctx, "browser");
    this.openImpl = openImpl;
    this.openUrlImpl = openUrlImpl;
  }

  open(): void {
    this.openImpl();
  }

  openUrl(args: OpenBrowserUrlArgs): Promise<void> {
    return this.openUrlImpl(args);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const BROWSER_TOOLS_ENABLED_SETTING: BrowserSettingsKey = "browser.enabled";

/** Returns a backtick fence strictly longer than any backtick run inside `body` (prevents Markdown fence breakout). */
function safeBacktickFence(body: string): string {
  let maxRun = 2;
  for (const match of body.matchAll(/`+/gu)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(maxRun + 1);
}

function sanitizeInlineUrl(url: string): string {
  return url.replace(/[\r\n`]+/gu, " ").trim();
}

function appendFencedBlock(lines: string[], heading: string, entries: readonly string[]): void {
  const body = entries.join("\n");
  const fence = safeBacktickFence(body);
  lines.push("", `**${heading}**`, `${fence}text`, body, fence);
}

function buildDiagnosticQuote(diag: BrowserDiagnosticsResult, t: Translate, total: number) {
  const pages = diag.pageErrors.slice(-15),
    network = diag.networkErrors.slice(-20);
  const notableConsole = diag.consoleLogs.filter((c) => c.level === "warning" || c.level === "error").slice(-25);
  const count = pages.length + network.length + notableConsole.length;
  const safeUrl = sanitizeInlineUrl(diag.url);
  const lines: string[] = [
    `### ${t("browser.diag.quoteHeading", { url: safeUrl })}`,
    `- ${t("browser.diag.quoteSummary", {
      consoleErrors: diag.summary.consoleErrors,
      consoleWarnings: diag.summary.consoleWarnings,
      networkErrors: diag.summary.networkErrors,
      pageErrors: diag.summary.pageErrors,
    })}`,
  ];
  if (count < total) lines.push(`- ${t("browser.diag.quoteRange", { count, total })}`);
  if (pages.length > 0) {
    appendFencedBlock(
      lines,
      t("browser.diag.quoteSectionPage"),
      pages.map((e) => `[${e.kind}] ${e.message} (${e.url})`),
    );
  }
  if (network.length > 0) {
    appendFencedBlock(
      lines,
      t("browser.diag.quoteSectionNetwork"),
      network.map((e) => {
        const status = e.statusCode !== null ? `HTTP ${e.statusCode}` : e.error;
        return `${e.method} ${e.url} -> ${status} [${e.resourceType}]`;
      }),
    );
  }
  if (notableConsole.length > 0) {
    appendFencedBlock(
      lines,
      t("browser.diag.quoteSectionConsole"),
      notableConsole.map((c) => {
        const loc = c.source !== "" ? ` (${c.source}:${c.line})` : "";
        return `[${c.level}] ${c.message}${loc}`;
      }),
    );
  }
  return {
    markdown: lines.join("\n"),
    label: count < total ? t("browser.diag.quotePartial", { count, total }) : t("browser.diag.quoteLabel", { count }),
  };
}

export const name = "browser";
export const inject = ["host", "panel", "shell", "slots", "commands", "settings", "native", "i18n"] as const;
export const Config = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const { host, panel, shell, slots, commands, settings, native, i18n } = ctx;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  settings.define(BROWSER_AUTO_REVEAL_SETTING, { schema: z.boolean(), default: true });
  const autoRevealSource = settings.source(BROWSER_AUTO_REVEAL_SETTING);
  const toolsEnabledSource = settings.source(BROWSER_TOOLS_ENABLED_SETTING);

  const store = createBrowserViewStore();
  const composerAvailable = createStore(false);
  let diagSeq = 0;
  let tabsSeq = 0;
  let epoch = 0;
  let disposed = false;
  let diagnosticViews = 0;
  let diagTimer: ReturnType<typeof setTimeout> | undefined;
  let queuedDiagnostics = false;

  const stopDiagnostics = () => {
    ++diagSeq;
    queuedDiagnostics = false;
    clearTimeout(diagTimer);
    diagTimer = undefined;
    store.setDiagnosticsLoading(false);
  };

  let composer: ComposerService | undefined;
  ctx.plugin({
    name: "browser-composer-bridge",
    inject: ["composer"],
    apply(inner: Context) {
      composer = inner.composer;
      composerAvailable.set(true);
      inner.effect(() => () => {
        composer = undefined;
        composerAvailable.set(false);
      });
    },
  });

  // Always detach any native WebContentsView if the browser desktop plugin itself unloads.
  ctx.effect(() => () => {
    disposed = true;
    ++epoch;
    stopDiagnostics();
    void native.browser
      .setViewport({ tabId: null, visible: false, captureSnapshot: false })
      .catch((error) => ctx.logger.warn("browser detach failed", { error }));
  });

  const reportError = (error: unknown): void => {
    if (isBrowserDisconnectedError(error)) return;
    if (isBrowserUnavailableError(error)) {
      store.setUnavailable();
      return;
    }
    if (isBrowserBlockedError(error)) {
      toast.error(i18n.t("browser.toast.blocked", { message: errorMessage(error) }));
      return;
    }
    toast.error(i18n.t("browser.toast.actionFailed", { message: errorMessage(error) }));
  };

  const openPanel = (): void => {
    panel.open({
      kind: BROWSER_TAB_KIND,
      key: BROWSER_TAB_KEY,
      params: {},
      reveal: true,
    });
  };

  const refreshDiagnostics = async (): Promise<void> => {
    const page = activePage(store.get());
    if (
      disposed ||
      !page ||
      page.loading ||
      !store.get().diagnosticsOpen ||
      diagnosticViews === 0 ||
      host.connection.getSnapshot().state !== "connected"
    )
      return;
    const seq = ++diagSeq;
    queuedDiagnostics = false;
    clearTimeout(diagTimer);
    diagTimer = undefined;
    store.setDiagnosticsLoading(true);
    try {
      const result = await host.request("browser/diagnostics", { tabId: page.id });
      if (seq !== diagSeq) return;
      if (result.tabId !== page.id || result.navigationRevision !== page.navigationRevision) {
        store.setDiagnosticsLoading(false);
        await refreshTabs();
        return;
      }
      store.setDiagnostics(result);
    } catch (error) {
      if (seq === diagSeq) {
        if (isBrowserDisconnectedError(error)) store.setDiagnosticsLoading(false);
        else store.setDiagnosticsError(errorMessage(error));
      }
    } finally {
      if (seq === diagSeq && queuedDiagnostics) scheduleDiagnostics();
    }
  };

  const scheduleDiagnostics = (): void => {
    if (!diagnosticViews || !store.get().diagnosticsOpen || diagTimer !== undefined || disposed) return;
    if (store.get().diagnosticsLoading) {
      queuedDiagnostics = true;
      return;
    }
    diagTimer = setTimeout(() => {
      diagTimer = undefined;
      void refreshDiagnostics();
    }, 150);
  };

  const acceptTabs = (next: BrowserTabsState): void => {
    const prev = activePage(store.get());
    if (!store.setTabs(next)) return;
    const page = activePage(store.get());
    if (page?.id !== prev?.id || page?.navigationRevision !== prev?.navigationRevision || page?.url !== prev?.url) {
      stopDiagnostics();
      if (page) void refreshDiagnostics();
    } else if (page) scheduleDiagnostics();
  };

  const refreshTabs = async (): Promise<void> => {
    if (disposed || host.connection.getSnapshot().state !== "connected") return;
    const generation = epoch;
    const seq = ++tabsSeq;
    const before = store.get().tabsRevision;
    try {
      const next = await host.request("browser/listTabs", {});
      if (generation === epoch) acceptTabs(next);
    } catch (error) {
      if (generation !== epoch || seq !== tabsSeq || store.get().tabsRevision !== before) return;
      if (isBrowserDisconnectedError(error)) return;
      if (isBrowserUnavailableError(error)) store.setUnavailable();
      else store.setTabsError(errorMessage(error));
    }
  };

  ctx.effect(() =>
    host.connection.subscribe(() => {
      if (host.connection.getSnapshot().state === "connected") return;
      ++epoch;
      stopDiagnostics();
      store.reset();
    }),
  );

  ctx.effect(() =>
    host.onNotification("browser/tabsChanged", (payload) => {
      if (!disposed && host.connection.getSnapshot().state === "connected") acceptTabs(payload);
    }),
  );

  ctx.effect(() =>
    host.onNotification("browser/reveal", () => {
      if (autoRevealSource.getSnapshot() === false) return;
      // P1-3: In multi-window mode, only auto-reveal the panel in the focused window instead of popping all windows.
      if (typeof document !== "undefined" && !document.hasFocus()) return;
      openPanel();
    }),
  );

  ctx.effect(() =>
    host.onConnected(() => {
      void refreshTabs();
    }),
  );

  const openUrl = async (args: OpenBrowserUrlArgs): Promise<void> => {
    openPanel();
    try {
      if (args.newTab === true || args.ephemeral === true) {
        await host.request("browser/createTab", {
          url: args.url,
          ...(args.ephemeral !== undefined ? { ephemeral: args.ephemeral } : {}),
          activate: true,
          reveal: true,
        });
      } else {
        const currentTabId = store.get().activeTabId;
        await host.request("browser/navigate", {
          ...(currentTabId !== null ? { tabId: currentTabId } : {}),
          action: "goto",
          url: args.url,
          reveal: true,
        });
      }
      await refreshTabs();
    } catch (error) {
      reportError(error);
    }
  };

  const deps: BrowserPanelTabDeps = {
    viewSource: store.source,
    connectionSource: host.connection,
    shellViewSource: shell.view,
    asideOpenSource: shell.asideOpen,
    autoRevealSource,
    toolsEnabledSource,
    composerAvailableSource: composerAvailable,
    t: i18n.t,
    setViewport: (req) => native.browser.setViewport(req),
    focusView: (tabId) => native.browser.focusView(tabId),
    onSnapshotCaptured: store.setSnapshot,
    onRefreshTabs: refreshTabs,
    observeDiagnostics: () => {
      if (++diagnosticViews === 1) void refreshDiagnostics();
      return () => {
        if (--diagnosticViews === 0) stopDiagnostics();
      };
    },
    onCreateTab: async (opts) => {
      try {
        await host.request("browser/createTab", {
          ...(opts?.url !== undefined ? { url: opts.url } : {}),
          ...(opts?.ephemeral !== undefined ? { ephemeral: opts.ephemeral } : {}),
          activate: true,
          reveal: false,
        });
        await refreshTabs();
      } catch (error) {
        reportError(error);
      }
    },
    onActivateTab: async (tabId) => {
      try {
        await host.request("browser/activateTab", { tabId });
        await refreshTabs();
      } catch (error) {
        reportError(error);
      }
    },
    onCloseTab: async (tabId) => {
      try {
        await host.request("browser/closeTab", { tabId });
        await refreshTabs();
      } catch (error) {
        reportError(error);
      }
    },
    onNavigate: async (url) => {
      try {
        const currentTabId = store.get().activeTabId;
        await host.request("browser/navigate", {
          ...(currentTabId !== null ? { tabId: currentTabId } : {}),
          action: "goto",
          url,
          reveal: false,
        });
        await refreshTabs();
      } catch (error) {
        reportError(error);
      }
    },
    onHistory: async (action) => {
      const tabId = store.get().activeTabId;
      if (tabId === null) return;
      try {
        await host.request("browser/navigate", { tabId, action, reveal: false });
        await refreshTabs();
      } catch (error) {
        reportError(error);
      }
    },
    onToggleDiagnostics: async () => {
      const next = !store.get().diagnosticsOpen;
      if (!next) stopDiagnostics();
      store.setDiagnosticsOpen(next);
    },
    onRefreshDiagnostics: refreshDiagnostics,
    onClearDiagnostics: async () => {
      const tabId = store.get().activeTabId;
      if (tabId === null) return;
      try {
        const revision = activePage(store.get())?.navigationRevision;
        await host.request("browser/diagnostics", { tabId, clear: true });
        const page = activePage(store.get());
        if (page?.id === tabId && page.navigationRevision === revision) {
          store.setDiagnostics(null);
          await refreshDiagnostics();
        }
        await refreshTabs();
      } catch (error) {
        reportError(error);
      }
    },
    onQuoteDiagnostics: () => {
      if (composer === undefined) {
        toast.error(i18n.t("browser.diag.composerUnavailable"));
        return;
      }
      const state = store.get();
      const diag = state.diagnostics;
      if (
        !diag ||
        state.diagnosticsError ||
        state.tabsError ||
        diag.tabId !== state.activeTabId ||
        diag.navigationRevision !== activePage(state)?.navigationRevision
      ) {
        toast.info(i18n.t("browser.diag.quoteEmpty"));
        return;
      }
      const total =
        diag.summary.consoleErrors +
        diag.summary.consoleWarnings +
        diag.summary.networkErrors +
        diag.summary.pageErrors;
      if (total === 0) {
        toast.info(i18n.t("browser.diag.quoteEmpty"));
        return;
      }
      composer.addQuote({
        id: `browser-diag-${diag.tabId}-${diag.navigationRevision}`,
        kind: "diagnostic",
        detail: diag.url,
        ...buildDiagnosticQuote(diag, i18n.t, total),
      });
      composer.focus();
      toast.success(i18n.t("browser.diag.quoteSent"));
    },
    onOpenDevTools: async () => {
      const tabId = store.get().activeTabId;
      if (tabId === null) return;
      try {
        await host.request("browser/openDevTools", { tabId });
      } catch (error) {
        reportError(error);
      }
    },
    onOpenExternal: (url) => {
      void native.shell.openExternal(url).catch((error: unknown) => reportError(error));
    },
    onSaveScreenshot: async () => {
      const tabId = store.get().activeTabId;
      if (tabId === null) return;
      try {
        const shot = await host.request("browser/screenshot", { tabId, format: "png" });
        const saved = await native.dialog.saveBinaryFile({
          title: i18n.t("browser.action.saveScreenshot"),
          defaultPath: `browser-${Date.now()}.png`,
          dataBase64: shot.dataBase64,
          filters: [{ name: i18n.t("browser.filter.png"), extensions: ["png"] }],
        });
        if (saved !== null) {
          toast.success(i18n.t("browser.toast.screenshotSaved", { path: saved }));
        }
      } catch (error) {
        toast.error(i18n.t("browser.toast.screenshotFailed", { message: errorMessage(error) }));
      }
    },
    onClearData: async () => {
      const tabId = store.get().activeTabId;
      try {
        await host.request("browser/clearData", tabId !== null ? { tabId } : {});
        toast.success(i18n.t("browser.toast.cleared"));
      } catch (error) {
        reportError(error);
      }
    },
    onToggleAutoReveal: () => {
      const next = autoRevealSource.getSnapshot() === false;
      void settings.set(BROWSER_AUTO_REVEAL_SETTING, next).catch((error: unknown) => reportError(error));
    },
    onToggleToolsEnabled: () => {
      const next = toolsEnabledSource.getSnapshot() === false;
      void settings.set(BROWSER_TOOLS_ENABLED_SETTING, next).catch((error: unknown) => reportError(error));
    },
  };

  panel.registerKind<BrowserPanelTabDeps>({
    kind: BROWSER_TAB_KIND,
    icon: "Globe",
    title: () => i18n.t("browser.tabTitle"),
    component: BrowserPanelTab,
    deps,
    launcher: {
      id: "browser",
      order: 60,
      label: () => i18n.t("browser.launcher"),
      defaultKey: BROWSER_TAB_KEY,
      defaultParams: () => ({}),
    },
  });

  slots.register(
    {
      name: "settings.page",
      key: "browser",
      order: 42,
      meta: {
        title: "browser.settings.title",
        icon: "Globe",
        keywords: "browser.settings.keywords",
      },
      inject: (): BrowserSettingsInjected => ({
        sources: {
          connection: host.connection,
          toolsEnabled: toolsEnabledSource,
          autoReveal: autoRevealSource,
        },
        onToggleToolsEnabled: deps.onToggleToolsEnabled,
        onToggleAutoReveal: deps.onToggleAutoReveal,
        onOpenBrowser: openPanel,
        onClearData: deps.onClearData,
      }),
    },
    BrowserSettingsPage,
  );

  commands.register({
    id: OPEN_BROWSER_COMMAND,
    title: "browser.command.open",
    run: () => openPanel(),
  });

  slots.register(
    {
      name: "settings.page",
      key: "browser",
      order: 42,
      meta: {
        title: "browser.settings.title",
        icon: "Globe",
        keywords: "browser.settings.keywords",
      },
      inject: (): BrowserSettingsInjected => ({
        sources: {
          connection: host.connection,
          toolsEnabled: toolsEnabledSource,
          autoReveal: autoRevealSource,
        },
        onToggleToolsEnabled: deps.onToggleToolsEnabled,
        onToggleAutoReveal: deps.onToggleAutoReveal,
        onOpenBrowser: openPanel,
        onClearData: deps.onClearData,
      }),
    },
    BrowserSettingsPage,
  );

  commands.register({
    id: OPEN_BROWSER_URL_COMMAND,
    title: "browser.command.openUrl",
    requiresArgs: true,
    allowCustomKeybinding: false,
    run: (args) => {
      void openUrl(args);
    },
  });

  new BrowserDesktopService(ctx, openPanel, openUrl);
}
