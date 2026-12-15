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
export type BrowserActKind =
  | "click"
  | "dblclick"
  | "hover"
  | "fill"
  | "fill_form"
  | "type"
  | "press"
  | "select"
  | "scroll"
  | "wait"
  | "dialog"
  | "upload"
  | "downloads";

export interface BrowserTabSummary {
  readonly navigationRevision: number;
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
  readonly pendingDialog?: {
    readonly type: "alert" | "confirm" | "prompt" | "beforeunload";
    readonly message: string;
  } | null;
}

export interface BrowserTabsState {
  /** Monotonic across snapshots and notifications in the same main process. */
  readonly revision: number;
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

export interface BrowserNetworkRequestSummary {
  readonly reqId: number;
  readonly ts: number;
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly statusCode: number | null;
  readonly mimeType: string;
  readonly error: string | null;
  readonly encodedDataLength: number;
}

export interface BrowserAuditIssue {
  readonly id: number;
  readonly ts: number;
  readonly code: string;
  readonly summary: string;
  readonly requestId?: number;
  readonly backendNodeId?: number;
}

export interface BrowserNetworkRequestDetail {
  readonly reqId: number;
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly statusCode: number | null;
  readonly statusText: string;
  readonly mimeType: string;
  readonly error: string | null;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly requestBody?: string;
  readonly responseBody?: string;
  readonly bodyTruncated?: boolean;
}

export interface BrowserDownloadEntry {
  readonly id: string;
  readonly url: string;
  readonly filename: string;
  readonly savePath: string;
  readonly state: "inProgress" | "completed" | "canceled" | "interrupted";
  readonly receivedBytes: number;
  readonly totalBytes: number;
  readonly startedAt: number;
  readonly completedAt?: number;
  readonly claimed: boolean;
}

export interface BrowserDiagnosticsResult {
  /** Generation of the active tab at read time, independent of an optional historical bucket. */
  readonly navigationRevision: number;
  readonly tabId: string;
  readonly url: string;
  readonly navigationIndex?: number;
  readonly savedNavigations?: number;
  readonly consoleLogs: readonly BrowserConsoleEntry[];
  readonly networkErrors: readonly BrowserNetworkErrorEntry[];
  readonly pageErrors: readonly BrowserPageErrorEntry[];
  readonly requests?: readonly BrowserNetworkRequestSummary[];
  readonly audits?: readonly BrowserAuditIssue[];
  readonly pendingDialog?: { readonly type: string; readonly message: string } | null;
  readonly downloads?: readonly BrowserDownloadEntry[];
  readonly requestDetail?: BrowserNetworkRequestDetail;
  readonly summary: {
    readonly consoleErrors: number;
    readonly consoleWarnings: number;
    readonly networkErrors: number;
    readonly pageErrors: number;
    readonly totalRequests?: number;
    readonly auditIssues?: number;
  };
}

export interface BrowserScreenshotAnnotation {
  readonly ref: string;
  readonly number: number;
  readonly role: string;
  readonly name: string;
  readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

export interface BrowserScreenshotResult {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly dataBase64: string;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
  /** CSS logical viewport width at capture time (present on unclipped viewport screenshots). */
  readonly viewportCssWidth?: number;
  /** CSS logical viewport height at capture time (present on unclipped viewport screenshots). */
  readonly viewportCssHeight?: number;
  /** Compositor device pixel ratio at capture time. */
  readonly devicePixelRatio?: number;
  readonly cached: boolean;
  readonly annotations?: readonly BrowserScreenshotAnnotation[];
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
  readonly hint?: string;
  readonly frameId?: string;
}

export interface BrowserSnapshotDelta {
  readonly kind: "unchanged" | "delta" | "full";
  readonly revision: number;
  readonly baseRevision?: number;
  readonly addedRefs?: readonly string[];
  readonly removedRefs?: readonly string[];
  readonly changedRefs?: readonly string[];
  readonly treeChange?: {
    readonly startLine: number;
    readonly deleteCount: number;
    readonly lines: readonly string[];
  };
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
  readonly modalScoped?: boolean;
  readonly revision?: number;
  readonly delta?: BrowserSnapshotDelta;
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
