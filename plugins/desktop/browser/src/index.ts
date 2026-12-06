// Desktop plugin `browser`: right workbench panel hosting the isolated built-in WebContentsView browser.

import { type Context, Service } from "@deepseek-ai/cordis";
import { isSokamiError } from "@sokami/contracts";
import type {} from "@sokami/desktop-commands";
import type { ComposerService } from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-native";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type { BrowserDiagnosticsResult, BrowserErrorCode, BrowserSettingsKey } from "@sokami/host-browser/protocol";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { BrowserPanelTab, type BrowserPanelTabDeps } from "./components/browser-panel-tab.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createBrowserViewStore } from "./store.ts";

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
const BROWSER_ERR_UNAVAILABLE: BrowserErrorCode = "browser.unavailable";
const BROWSER_ERR_BLOCKED: BrowserErrorCode = "browser.blocked";

function isUnavailableError(error: unknown): boolean {
  return isSokamiError(error) && error.code === BROWSER_ERR_UNAVAILABLE;
}

function isBlockedError(error: unknown): boolean {
  return isSokamiError(error) && error.code === BROWSER_ERR_BLOCKED;
}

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

function buildDiagnosticQuoteMarkdown(diag: BrowserDiagnosticsResult, t: Translate): string {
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
  if (diag.pageErrors.length > 0) {
    appendFencedBlock(
      lines,
      t("browser.diag.quoteSectionPage"),
      diag.pageErrors.slice(-15).map((e) => `[${e.kind}] ${e.message} (${e.url})`),
    );
  }
  if (diag.networkErrors.length > 0) {
    appendFencedBlock(
      lines,
      t("browser.diag.quoteSectionNetwork"),
      diag.networkErrors.slice(-20).map((e) => {
        const status = e.statusCode !== null ? `HTTP ${e.statusCode}` : e.error;
        return `${e.method} ${e.url} -> ${status} [${e.resourceType}]`;
      }),
    );
  }
  const notableConsole = diag.consoleLogs.filter((c) => c.level === "error" || c.level === "warning");
  if (notableConsole.length > 0) {
    appendFencedBlock(
      lines,
      t("browser.diag.quoteSectionConsole"),
      notableConsole.slice(-25).map((c) => {
        const loc = c.source !== "" ? ` (${c.source}:${c.line})` : "";
        return `[${c.level}] ${c.message}${loc}`;
      }),
    );
  }
  return lines.join("\n");
}

export const name = "browser";
export const inject = ["host", "panel", "shell", "commands", "settings", "native", "i18n"] as const;
export const Config = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const { host, panel, shell, commands, settings, native, i18n } = ctx;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  settings.define(BROWSER_AUTO_REVEAL_SETTING, { schema: z.boolean(), default: true });
  const autoRevealSource = settings.source(BROWSER_AUTO_REVEAL_SETTING);
  const toolsEnabledSource = settings.source(BROWSER_TOOLS_ENABLED_SETTING);

  const store = createBrowserViewStore();
  const composerAvailable = createStore(false);
  let diagSeq = 0;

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
    void native.browser.setViewport({ tabId: null, visible: false, captureSnapshot: false }).catch(() => {});
  });

  const reportError = (error: unknown): void => {
    if (isUnavailableError(error)) {
      store.setUnavailable();
      return;
    }
    if (isBlockedError(error)) {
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

  const refreshTabs = async (): Promise<void> => {
    if (host.connection.getSnapshot().state !== "connected") return;
    try {
      const next = await host.request("browser/listTabs", {});
      store.setTabs(next);
    } catch (error) {
      if (isUnavailableError(error)) {
        store.setUnavailable();
      }
    }
  };

  const refreshDiagnostics = async (): Promise<void> => {
    const seq = ++diagSeq;
    const activeTabId = store.get().activeTabId;
    if (activeTabId === null || host.connection.getSnapshot().state !== "connected") {
      store.setDiagnostics(null);
      return;
    }
    store.setDiagnosticsLoading(true);
    try {
      const diag = await host.request("browser/diagnostics", { tabId: activeTabId });
      if (seq !== diagSeq || store.get().activeTabId !== activeTabId) return;
      store.setDiagnostics(diag);
    } catch {
      if (seq === diagSeq) store.setDiagnosticsLoading(false);
    }
  };

  ctx.effect(() =>
    host.onNotification("browser/tabsChanged", (payload) => {
      store.setTabs(payload);
      if (store.get().diagnosticsOpen) {
        void refreshDiagnostics();
      }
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
    onSnapshotCaptured: (tabId, dataUrl) => store.setSnapshot(tabId, dataUrl),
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
        if (store.get().diagnosticsOpen) void refreshDiagnostics();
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
      store.setDiagnosticsOpen(next);
      if (next) await refreshDiagnostics();
    },
    onRefreshDiagnostics: refreshDiagnostics,
    onClearDiagnostics: async () => {
      const tabId = store.get().activeTabId;
      if (tabId === null) return;
      try {
        await host.request("browser/diagnostics", { tabId, clear: true });
        await refreshDiagnostics();
        await refreshTabs();
      } catch (error) {
        reportError(error);
      }
    },
    onSendDiagnosticsToAi: () => {
      if (composer === undefined) {
        toast.error(i18n.t("browser.diag.composerUnavailable"));
        return;
      }
      const diag = store.get().diagnostics;
      if (diag === null || diag.tabId !== store.get().activeTabId) {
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
        id: `browser-diag-${diag.tabId}`,
        kind: "diagnostic",
        label: i18n.t("browser.diag.quoteLabel", { count: total }),
        detail: diag.url,
        markdown: buildDiagnosticQuoteMarkdown(diag, i18n.t),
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

  commands.register({
    id: OPEN_BROWSER_COMMAND,
    title: "browser.command.open",
    run: () => openPanel(),
  });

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
