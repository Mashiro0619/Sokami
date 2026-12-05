// Contract of `@sokami/host-browser`: isolated built-in browser tabs, diagnostics, screenshots, RPC and notifications.
// Pure types and constants only — zero runtime dependencies.

export const BrowserSettingsKey = {
  enabled: "browser.enabled",
} as const;
export type BrowserSettingsKey = (typeof BrowserSettingsKey)[keyof typeof BrowserSettingsKey];

export const BrowserErrorCode = {
  unavailable: "browser.unavailable",
  blocked: "browser.blocked",
  notFound: "browser.not_found",
  timeout: "browser.timeout",
  failed: "browser.failed",
} as const;
export type BrowserErrorCode = (typeof BrowserErrorCode)[keyof typeof BrowserErrorCode];

export type BrowserConsoleLevel = "error" | "warning" | "info" | "debug";
export type BrowserNavigateAction = "goto" | "back" | "forward" | "reload" | "stop";
export type BrowserWaitUntil = "commit" | "domcontentloaded" | "load";
export type BrowserActKind = "click" | "dblclick" | "hover" | "fill" | "type" | "press" | "select" | "scroll" | "wait";

export interface BrowserTabSummary {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly ephemeral: boolean;
  readonly lastError: string | null;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly createdAt: number;
}

export interface BrowserTabsState {
  readonly tabs: readonly BrowserTabSummary[];
  readonly activeTabId: string | null;
}

export interface BrowserConsoleEntry {
  readonly ts: number;
  readonly level: BrowserConsoleLevel;
  readonly message: string;
  readonly source: string;
  readonly line: number;
}

export interface BrowserNetworkErrorEntry {
  readonly ts: number;
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly statusCode: number | null;
  readonly error: string;
}

export interface BrowserPageErrorEntry {
  readonly ts: number;
  readonly kind: "load" | "crash" | "blocked";
  readonly url: string;
  readonly message: string;
}

export interface BrowserDiagnosticsResult {
  readonly tabId: string;
  readonly url: string;
  readonly consoleLogs: readonly BrowserConsoleEntry[];
  readonly networkErrors: readonly BrowserNetworkErrorEntry[];
  readonly pageErrors: readonly BrowserPageErrorEntry[];
  readonly summary: {
    readonly consoleErrors: number;
    readonly consoleWarnings: number;
    readonly networkErrors: number;
    readonly pageErrors: number;
  };
}

export interface BrowserScreenshotResult {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly dataBase64: string;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
  readonly cached: boolean;
}

export interface BrowserSnapshotElement {
  readonly ref: string;
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly rect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly value?: string;
  readonly href?: string;
  readonly disabled?: boolean;
  readonly checked?: boolean;
  readonly expanded?: boolean;
}

export interface BrowserSnapshotResult {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly viewport: {
    readonly width: number;
    readonly height: number;
    readonly scrollX: number;
    readonly scrollY: number;
  };
  readonly selectorFound: boolean;
  readonly elements: readonly BrowserSnapshotElement[];
  readonly text: string;
  readonly textTruncated: boolean;
  readonly axTree?: string;
  readonly axNodeCount?: number;
  readonly axTruncated?: boolean;
}

declare module "@sokami/contracts" {
  interface SettingValues {
    "browser.enabled": boolean;
  }

  interface Methods {
    "browser/listTabs": {
      params: Record<string, never>;
      result: BrowserTabsState;
    };
    "browser/createTab": {
      params: {
        readonly url?: string;
        readonly ephemeral?: boolean;
        readonly activate?: boolean;
        readonly reveal?: boolean;
      };
      result: { readonly tab: BrowserTabSummary; readonly activeTabId: string | null };
    };
    "browser/activateTab": {
      params: { readonly tabId: string; readonly reveal?: boolean };
      result: { readonly tab: BrowserTabSummary; readonly activeTabId: string | null };
    };
    "browser/closeTab": {
      params: { readonly tabId?: string };
      result: { readonly closed: boolean; readonly activeTabId: string | null };
    };
    "browser/navigate": {
      params: {
        readonly tabId?: string;
        readonly action?: BrowserNavigateAction;
        readonly url?: string;
        readonly waitUntil?: BrowserWaitUntil;
        readonly timeoutMs?: number;
        readonly reveal?: boolean;
      };
      result: { readonly tab: BrowserTabSummary; readonly activeTabId: string | null };
    };
    "browser/diagnostics": {
      params: {
        readonly tabId?: string;
        readonly level?: BrowserConsoleLevel;
        readonly clear?: boolean;
      };
      result: BrowserDiagnosticsResult;
    };
    "browser/clearData": {
      params: { readonly tabId?: string };
      result: { readonly cleared: boolean };
    };
    "browser/screenshot": {
      params: {
        readonly tabId?: string;
        readonly format?: "png" | "jpeg";
        readonly quality?: number;
      };
      result: BrowserScreenshotResult;
    };
    "browser/openDevTools": {
      params: { readonly tabId?: string };
      result: { readonly opened: boolean; readonly tabId: string };
    };
  }

  interface Notifications {
    "browser/tabsChanged": BrowserTabsState;
    "browser/reveal": { readonly tabId: string };
  }
}
