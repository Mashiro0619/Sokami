// Main-process controller for Sokami's isolated built-in browser (`WebContentsView` + persistent CDP 1.3).
// Security boundary: dedicated Electron partition (`persist:sokami-browser` or pooled ephemeral slots), NO preload
// (`window.sokami` is never exposed), strict protocol/metadata/DNS-rebinding guard, subframe & popup containment,
// all OS/device/clipboard/login/cert permissions denied, safe isolated download ledger, and persistent in-process CDP 1.3.

import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Script } from "node:vm";
import { newId } from "@sokami/contracts";
import type { BrowserViewportRequest, BrowserViewportResult } from "@sokami/desktop-native/bridge";
import { buildElectronProxyConfig, type EffectiveProxy } from "@sokami/safe-net";
import { type BrowserWindow, type Session, session, WebContentsView } from "electron";
import {
  isAllowedBrowserRequest,
  isBlockedMetadataIp,
  isIpLiteralHost,
  isPureDirectProxyResult,
  isSensitiveInternalHostname,
  normalizeBrowserInput,
  sanitizeBrowserUserAgent,
  sanitizeDisplayUrl,
  validateBrowserUrl,
} from "../browser-url.ts";
import type { MainLog } from "../log.ts";
import { text } from "../strings.ts";
import { type DownloadLedgerEntry, executeBrowserAction, TabDownloadLedger } from "./actionability.ts";
import { BrowserManagerError, type PendingJsDialog, TabCdpSession } from "./cdp-session.ts";
import {
  type BrowserConsoleEntry,
  type BrowserNetworkErrorEntry,
  type BrowserPageErrorEntry,
  TabDiagnosticsCollector,
} from "./diagnostics.ts";
import { type CachedSnapshot, captureBrowserScreenshot } from "./screenshot.ts";
import { captureUnifiedSnapshot, TabRefStore } from "./snapshot.ts";

export type {
  BrowserConsoleEntry,
  BrowserNetworkErrorEntry,
  BrowserPageErrorEntry,
  DownloadLedgerEntry,
  PendingJsDialog,
};
export { BrowserManagerError };

export const BROWSER_PERSIST_PARTITION = "persist:sokami-browser";
const EPHEMERAL_PARTITION_PREFIX = "sokami-browser-ephemeral-slot-";
const MAX_TABS = 12;
const MAX_EVAL_EXPRESSION_CHARS = 16_384;
const MAX_EVAL_ARGS_BYTES = 128 * 1024;
const MAX_EVAL_RESULT_CHARS = 32_768;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
const LIVE_CAPTURE_TIMEOUT_MS = 4_000;
const OCCLUSION_CAPTURE_TIMEOUT_MS = 1_200;
const DNS_RESOLVE_TIMEOUT_MS = 3_000;
const DNS_CACHE_ALLOW_TTL_MS = 2_000;
const DNS_CACHE_BLOCK_TTL_MS = 2_000;
const DEFAULT_VIEW_BOUNDS = { x: 0, y: 0, width: 1280, height: 800 } as const;
const WIN_STATUS_BREAKPOINT_EXIT_CODE = -2147483645;
const POPUP_RATE_WINDOW_MS = 10_000;
const POPUP_RATE_LIMIT = 3;
const ALLOWED_POPUP_DISPOSITIONS = new Set(["foreground-tab", "background-tab", "new-window"]);

export interface BrowserTabRecordSummary {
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
  readonly pendingDialog?: { readonly type: PendingJsDialog["type"]; readonly message: string } | null;
}

interface TabEntry {
  readonly id: string;
  readonly view: WebContentsView;
  readonly webContentsId: number;
  readonly partition: string;
  readonly ephemeralSlot: number | null;
  readonly targetSession: Session;
  readonly ephemeral: boolean;
  readonly createdAt: number;
  readonly cdp: TabCdpSession;
  readonly refStore: TabRefStore;
  readonly diagnostics: TabDiagnosticsCollector;
  readonly downloadLedger: TabDownloadLedger;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  lastError: string | null;
  pendingBlockReason: string | null;
  pendingBlockNavSeq: number;
  navSeq: number;
  /** Changes on every main-frame navigation, including page-initiated and same-URL reloads. */
  navigationRevision: number;
  opQueue: Promise<void>;
  popupTimestamps: number[];
  cachedSnapshot: CachedSnapshot | null;
  attachedWindow: BrowserWindow | null;
  viewVisible: boolean;
  disposed: boolean;
}

export interface BrowserManager {
  isIsolatedSession(target: Session): boolean;
  setViewport(ownerWindow: BrowserWindow, request: BrowserViewportRequest): Promise<BrowserViewportResult>;
  focusView(ownerWindow: BrowserWindow, tabId: string): void;
  handleCall(action: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  dispose(): void;
}

export interface BrowserManagerOptions {
  readonly log: MainLog;
  readonly installMode?: string;
  readonly downloadRoot?: string;
  readonly onEvent: (event: string, payload: unknown) => void;
  readonly onProxyChanged?: (proxy: EffectiveProxy) => void;
}

function normalizeConsoleLevel(raw: unknown): BrowserConsoleEntry["level"] {
  if (raw === "error" || raw === "warning" || raw === "info" || raw === "debug") return raw;
  return "info";
}

function parseOptionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

function parseOptionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key];
  return typeof value === "boolean" ? value : undefined;
}

function parseOptionalNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function classifyEvalSyntax(expression: string): "expression" | "block" {
  try {
    new Script(`(async (args) => (\n${expression}\n))`);
    return "expression";
  } catch {
    return "block";
  }
}

function sanitizeDownloadFilename(raw: string): string {
  const cleaned = [...basename(raw)]
    .map((ch) => {
      const code = ch.charCodeAt(0);
      if (code <= 0x1f || code === 0x7f || '<>:"/\\|?*'.includes(ch)) return "_";
      return ch;
    })
    .join("")
    .trim();
  if (cleaned === "" || cleaned === "." || cleaned === "..") return "download.bin";
  return cleaned.slice(0, 120);
}

async function wipeSessionCompletely(targetSession: Session): Promise<void> {
  await targetSession.clearStorageData().catch(() => {});
  await targetSession.clearCache().catch(() => {});
  await targetSession.clearAuthCache().catch(() => {});
  await targetSession.clearHostResolverCache().catch(() => {});
  await targetSession.clearCodeCaches({}).catch(() => {});
}

/** Creates the singleton isolated built-in browser controller in the Electron main process. */
export function createBrowserManager(options: BrowserManagerOptions): BrowserManager {
  const { log, onEvent } = options;
  const downloadRoot = options.downloadRoot ?? join(tmpdir(), "sokami-browser-downloads");
  try {
    mkdirSync(downloadRoot, { recursive: true });
  } catch {
    // Will be retried lazily before saving downloads.
  }

  const tabs = new Map<string, TabEntry>();
  const tabByWebContentsId = new Map<number, TabEntry>();
  const guardedSessions = new WeakSet<Session>();
  const isolatedSessions = new WeakSet<Session>();
  const liveSessions = new Set<Session>();
  let currentProxy: EffectiveProxy = { mode: "system" };
  const sessionDnsCaches = new WeakMap<Session, Map<string, { reason: string | null; expiresAt: number }>>();
  const sessionDnsInflight = new WeakMap<Session, Map<string, Promise<string | null>>>();
  const windowActiveTab = new WeakMap<BrowserWindow, string>();
  const windowViewportSeq = new WeakMap<BrowserWindow, number>();
  const trackedWindows = new WeakSet<BrowserWindow>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const sessionDefaultTab = new Map<string, string>();
  const freeEphemeralSlots: number[] = Array.from({ length: MAX_TABS }, (_v, i) => i);
  let tabsRevision = 0;
  let activeTabId: string | null = null;
  let disposed = false;
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;

  function runTabSerial<T>(tab: TabEntry, fn: () => Promise<T>): Promise<T> {
    const next = tab.opQueue.then(fn, fn);
    tab.opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function assertAlive(tab: TabEntry, signal?: AbortSignal, allowCrashed = false): void {
    if (signal?.aborted) {
      throw new BrowserManagerError("platform.browser_timeout", "Browser operation was cancelled");
    }
    if (disposed || tab.disposed || tab.view.webContents.isDestroyed()) {
      throw new BrowserManagerError("platform.browser_failed", "Browser tab is closed");
    }
    if (!allowCrashed && tab.view.webContents.isCrashed()) {
      throw new BrowserManagerError(
        "platform.browser_failed",
        tab.lastError ?? "Browser tab renderer process has crashed; reload or navigate to recover.",
      );
    }
  }

  function withTimeout<T>(promise: Promise<T>, ms: number, message: string, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new BrowserManagerError("platform.browser_timeout", "Browser operation was cancelled"));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (timer !== undefined) activeTimers.delete(timer);
        reject(new BrowserManagerError("platform.browser_timeout", message));
      }, ms);
      activeTimers.add(timer);
      if (signal !== undefined) {
        onAbort = () => reject(new BrowserManagerError("platform.browser_timeout", "Browser operation was cancelled"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    return Promise.race([promise, guard]).finally(() => {
      if (timer !== undefined) {
        clearTimeout(timer);
        activeTimers.delete(timer);
      }
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    });
  }

  function invalidatePage(tab: TabEntry): void {
    tab.navigationRevision++;
    tab.cachedSnapshot = null;
  }

  function cachedViewport(tab: TabEntry): BrowserViewportResult {
    const snapshot = tab.cachedSnapshot;
    if (!snapshot || tab.loading || snapshot.url !== tab.url) return {};
    return {
      snapshotTabId: tab.id,
      snapshotNavigationRevision: tab.navigationRevision,
      snapshotDataUrl: `data:${snapshot.mimeType};base64,${snapshot.dataBase64}`,
    };
  }

  function summaryOf(tab: TabEntry): BrowserTabRecordSummary {
    const counts = tab.diagnostics.getErrorCounts();
    const dlg = tab.cdp.currentDialog;
    return {
      id: tab.id,
      navigationRevision: tab.navigationRevision,
      url: sanitizeDisplayUrl(tab.url, 2048),
      title: tab.title,
      loading: tab.loading,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      ephemeral: tab.ephemeral,
      lastError: tab.lastError,
      errorCount: counts.errorCount,
      warningCount: counts.warningCount,
      createdAt: tab.createdAt,
      ...(dlg !== null ? { pendingDialog: { type: dlg.type, message: dlg.message } } : {}),
    };
  }

  function statePayload(): {
    readonly revision: number;
    readonly tabs: readonly BrowserTabRecordSummary[];
    readonly activeTabId: string | null;
  } {
    return {
      revision: ++tabsRevision,
      tabs: [...tabs.values()].map(summaryOf),
      activeTabId,
    };
  }

  function emitTabsChanged(immediate = false): void {
    if (disposed) return;
    if (immediate) {
      if (notifyTimer !== undefined) {
        clearTimeout(notifyTimer);
        activeTimers.delete(notifyTimer);
        notifyTimer = undefined;
      }
      onEvent("tabsChanged", statePayload());
      return;
    }
    if (notifyTimer !== undefined) return;
    notifyTimer = setTimeout(() => {
      if (notifyTimer !== undefined) activeTimers.delete(notifyTimer);
      notifyTimer = undefined;
      if (disposed) return;
      onEvent("tabsChanged", statePayload());
    }, 30);
    activeTimers.add(notifyTimer);
  }

  function emitReveal(tabId: string): void {
    if (disposed) return;
    onEvent("reveal", { tabId });
  }

  function recordBlocked(tab: TabEntry | undefined, rawUrl: string, reason: string, isMainFrame: boolean): void {
    if (tab === undefined) return;
    if (isMainFrame) {
      tab.lastError = reason;
      tab.pendingBlockReason = reason;
      tab.pendingBlockNavSeq = tab.navSeq;
    }
    tab.diagnostics.recordPageError({
      ts: Date.now(),
      kind: "blocked",
      url: sanitizeDisplayUrl(rawUrl, 500),
      message: reason,
    });
    emitTabsChanged();
  }

  async function checkHostDnsNotMetadata(
    targetSession: Session,
    hostname: string,
    requestUrl?: string,
  ): Promise<string | null> {
    if (isIpLiteralHost(hostname)) {
      return isBlockedMetadataIp(hostname) ? `Blocked cloud metadata IP "${hostname}"` : null;
    }
    const lower = hostname.trim().toLowerCase().replace(/\.+$/u, "");
    if (lower === "localhost" || lower.endsWith(".localhost")) return null;

    let cache = sessionDnsCaches.get(targetSession);
    if (cache === undefined) {
      cache = new Map();
      sessionDnsCaches.set(targetSession, cache);
    }
    const now = Date.now();
    const cached = cache.get(lower);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.reason;
    }

    let inflight = sessionDnsInflight.get(targetSession);
    if (inflight === undefined) {
      inflight = new Map();
      sessionDnsInflight.set(targetSession, inflight);
    }
    const existing = inflight.get(lower);
    if (existing !== undefined) return existing;

    const cacheMap = cache;
    const inflightMap = inflight;
    const storeResult = (reason: string | null): string | null => {
      cacheMap.set(lower, {
        reason,
        expiresAt: Date.now() + (reason === null ? DNS_CACHE_ALLOW_TTL_MS : DNS_CACHE_BLOCK_TTL_MS),
      });
      if (cacheMap.size > 512) {
        const oldest = cacheMap.keys().next().value;
        if (oldest !== undefined) cacheMap.delete(oldest);
      }
      return reason;
    };

    const pending = (async (): Promise<string | null> => {
      try {
        const resolved = await withTimeout(
          targetSession.resolveHost(lower),
          DNS_RESOLVE_TIMEOUT_MS,
          `DNS lookup timed out for ${lower}`,
        );
        for (const endpoint of resolved.endpoints) {
          if (isBlockedMetadataIp(endpoint.address)) {
            return storeResult(
              `Blocked host "${lower}": resolved to cloud metadata / link-local address ${endpoint.address}`,
            );
          }
        }
        return storeResult(null);
      } catch {
        if (isSensitiveInternalHostname(lower)) {
          return storeResult(`Blocked internal metadata-like host "${lower}" (DNS resolution failed)`);
        }
        const proxyProbeUrl =
          requestUrl !== undefined && (requestUrl.startsWith("http://") || requestUrl.startsWith("https://"))
            ? requestUrl
            : `https://${lower}/`;
        try {
          const proxyStr = await withTimeout(
            targetSession.resolveProxy(proxyProbeUrl),
            DNS_RESOLVE_TIMEOUT_MS,
            `Proxy resolution timed out for ${lower}`,
          );
          if (isPureDirectProxyResult(proxyStr)) {
            return storeResult(`Blocked host "${lower}": DNS resolution failed on direct connection`);
          }
        } catch {
          return storeResult(`Blocked host "${lower}": DNS and proxy resolution failed`);
        }
        return storeResult(null);
      } finally {
        inflightMap.delete(lower);
      }
    })();

    inflightMap.set(lower, pending);
    return pending;
  }

  function applyProxyToSession(targetSession: Session): Promise<void> {
    const cfg = buildElectronProxyConfig(currentProxy);
    return targetSession
      .setProxy(cfg)
      .then(() => targetSession.clearHostResolverCache().catch(() => {}))
      .catch((err: unknown) => {
        log.warn("browser", "failed to apply proxy configuration to browser session", { error: err });
      });
  }

  function ensureSessionGuards(targetSession: Session): void {
    isolatedSessions.add(targetSession);
    liveSessions.add(targetSession);
    if (guardedSessions.has(targetSession)) return;
    guardedSessions.add(targetSession);
    void applyProxyToSession(targetSession);

    const cleanUa = sanitizeBrowserUserAgent(targetSession.getUserAgent());
    if (cleanUa !== "") {
      targetSession.setUserAgent(cleanUa);
    }

    targetSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    targetSession.setPermissionCheckHandler(() => false);
    targetSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
    targetSession.setDevicePermissionHandler(() => false);
    targetSession.setBluetoothPairingHandler((_details, callback) => callback({ confirmed: false }));
    const cancelPicker = (event: { preventDefault(): void }, _details?: unknown, callback?: unknown): void => {
      event.preventDefault();
      if (typeof callback === "function") {
        try {
          (callback as (id?: string) => void)("");
        } catch {
          // Ignore already-settled picker callback.
        }
      }
    };
    (targetSession as unknown as { on(event: string, listener: typeof cancelPicker): void }).on(
      "select-hid-device",
      cancelPicker,
    );
    (targetSession as unknown as { on(event: string, listener: typeof cancelPicker): void }).on(
      "select-usb-device",
      cancelPicker,
    );
    (targetSession as unknown as { on(event: string, listener: typeof cancelPicker): void }).on(
      "select-serial-port",
      cancelPicker,
    );

    // Safe isolated download ledger: route downloads ONLY into the sandboxed per-tab download directory.
    targetSession.on("will-download", (_event, item, wc) => {
      const owner = tabByWebContentsId.get(wc.id);
      if (owner === undefined || owner.disposed) {
        item.cancel();
        return;
      }
      const totalBytes = item.getTotalBytes();
      if (totalBytes > MAX_DOWNLOAD_BYTES) {
        item.cancel();
        return;
      }
      const id = `dwn_${randomUUID().slice(0, 12)}`;
      const filename = sanitizeDownloadFilename(item.getFilename());
      const tabDir = owner.downloadLedger.downloadDir;
      try {
        mkdirSync(tabDir, { recursive: true });
      } catch {
        item.cancel();
        return;
      }
      const savePath = join(tabDir, `${id}-${filename}`);
      item.setSavePath(savePath);
      const entry: DownloadLedgerEntry = {
        id,
        url: sanitizeDisplayUrl(item.getURL(), 500),
        filename,
        savePath,
        state: "inProgress",
        receivedBytes: 0,
        totalBytes,
        startedAt: Date.now(),
        claimed: false,
      };
      owner.downloadLedger.add(entry);
      item.on("updated", (_ev, state) => {
        entry.receivedBytes = item.getReceivedBytes();
        if (entry.receivedBytes > MAX_DOWNLOAD_BYTES) {
          item.cancel();
          entry.state = "canceled";
          return;
        }
        if (state === "interrupted") entry.state = "interrupted";
      });
      item.once("done", (_ev, state) => {
        entry.receivedBytes = item.getReceivedBytes();
        entry.completedAt = Date.now();
        entry.state = state === "completed" ? "completed" : state === "cancelled" ? "canceled" : "interrupted";
      });
    });

    targetSession.webRequest.onBeforeRequest((details, callback) => {
      const safeCallback = (resp: Electron.CallbackResponse): void => {
        try {
          callback(resp);
        } catch {
          // Ignore callback invocation after tab close or session teardown.
        }
      };
      if (
        details.url.startsWith("chrome-error://") ||
        details.url.startsWith("devtools://") ||
        details.url.startsWith("chrome-devtools://")
      ) {
        safeCallback({});
        return;
      }
      const owner = details.webContentsId !== undefined ? tabByWebContentsId.get(details.webContentsId) : undefined;
      const isMain = details.resourceType === "mainFrame";
      if (!isAllowedBrowserRequest(details.url, details.resourceType)) {
        recordBlocked(
          owner,
          details.url,
          `Blocked ${details.resourceType} request to ${sanitizeDisplayUrl(details.url, 200)}`,
          isMain,
        );
        safeCallback({ cancel: true });
        return;
      }

      if (
        details.url.startsWith("http://") ||
        details.url.startsWith("https://") ||
        details.url.startsWith("ws://") ||
        details.url.startsWith("wss://")
      ) {
        let parsed: URL;
        try {
          parsed = new URL(details.url);
        } catch {
          safeCallback({ cancel: true });
          return;
        }
        if (!isIpLiteralHost(parsed.hostname)) {
          void checkHostDnsNotMetadata(targetSession, parsed.hostname, details.url).then(
            (reason) => {
              if (reason !== null) {
                recordBlocked(owner, details.url, reason, isMain);
                log.warn("browser", "blocked metadata DNS request", { host: parsed.hostname });
                safeCallback({ cancel: true });
              } else {
                safeCallback({});
              }
            },
            () => safeCallback({ cancel: true }),
          );
          return;
        }
      }
      safeCallback({});
    });

    // F-P1-41 (BR-3): Cancelable `onHeadersReceived` defense-in-depth verifying the actual connected `details.ip`
    // (defeating DNS-rebinding TOCTOU) and blocking 3xx `Location` redirects to metadata or disallowed schemes.
    targetSession.webRequest.onHeadersReceived((details, callback) => {
      const safeCallback = (resp: Electron.HeadersReceivedResponse): void => {
        try {
          callback(resp);
        } catch {
          // Ignore callback invocation after teardown.
        }
      };
      const owner = details.webContentsId !== undefined ? tabByWebContentsId.get(details.webContentsId) : undefined;
      const isMain = details.resourceType === "mainFrame";
      const remoteIp = (details as Electron.OnHeadersReceivedListenerDetails & { readonly ip?: string }).ip;
      if (typeof remoteIp === "string" && remoteIp !== "" && isBlockedMetadataIp(remoteIp)) {
        const dnsCache = sessionDnsCaches.get(targetSession);
        try {
          const parsedHost = new URL(details.url).hostname.trim().toLowerCase().replace(/\.+$/u, "");
          dnsCache?.delete(parsedHost);
        } catch {
          // Ignore malformed URL.
        }
        recordBlocked(owner, details.url, `Blocked response from cloud metadata / link-local IP ${remoteIp}`, isMain);
        log.warn("browser", "blocked response from metadata IP in onHeadersReceived", { ip: remoteIp });
        safeCallback({ cancel: true });
        return;
      }
      if (details.statusCode >= 300 && details.statusCode < 400 && details.responseHeaders !== undefined) {
        const locationEntry = Object.entries(details.responseHeaders).find(([k]) => k.toLowerCase() === "location");
        const rawLocation = Array.isArray(locationEntry?.[1]) ? locationEntry[1][0] : undefined;
        if (typeof rawLocation === "string" && rawLocation.trim() !== "") {
          try {
            const resolvedLocation = new URL(rawLocation, details.url).href;
            if (!isAllowedBrowserRequest(resolvedLocation, details.resourceType)) {
              recordBlocked(
                owner,
                resolvedLocation,
                `Blocked ${details.statusCode} redirect to ${sanitizeDisplayUrl(resolvedLocation, 200)}`,
                isMain,
              );
              safeCallback({ cancel: true });
              return;
            }
          } catch {
            safeCallback({ cancel: true });
            return;
          }
        }
      }
      safeCallback({});
    });

    targetSession.webRequest.onBeforeRedirect((details) => {
      if (details.ip !== undefined && details.ip !== "" && isBlockedMetadataIp(details.ip)) {
        const owner = details.webContentsId !== undefined ? tabByWebContentsId.get(details.webContentsId) : undefined;
        recordBlocked(
          owner,
          details.redirectURL,
          `Blocked redirect involving metadata address ${details.ip}`,
          details.resourceType === "mainFrame",
        );
      }
    });

    targetSession.webRequest.onCompleted((details) => {
      if (details.statusCode < 400 || details.webContentsId === undefined) return;
      const owner = tabByWebContentsId.get(details.webContentsId);
      if (owner === undefined) return;
      owner.diagnostics.recordFallbackNetworkError({
        ts: Date.now(),
        method: details.method,
        url: sanitizeDisplayUrl(details.url, 500),
        resourceType: details.resourceType,
        statusCode: details.statusCode,
        error: `HTTP ${details.statusCode}`,
      });
    });

    targetSession.webRequest.onErrorOccurred((details) => {
      if (details.error === "net::ERR_ABORTED" || details.webContentsId === undefined) return;
      const owner = tabByWebContentsId.get(details.webContentsId);
      if (owner === undefined) return;
      owner.diagnostics.recordFallbackNetworkError({
        ts: Date.now(),
        method: details.method,
        url: sanitizeDisplayUrl(details.url, 500),
        resourceType: details.resourceType,
        statusCode: null,
        error: details.error,
      });
    });
  }

  function detachTabFromWindow(tab: TabEntry): void {
    const owner = tab.attachedWindow;
    tab.attachedWindow = null;
    tab.viewVisible = false;
    if (owner === null || owner.isDestroyed()) return;
    if (windowActiveTab.get(owner) === tab.id) {
      windowActiveTab.delete(owner);
    }
    try {
      owner.contentView.removeChildView(tab.view);
    } catch {
      // View may already be detached during window teardown.
    }
  }

  function detachWindowActiveTab(owner: BrowserWindow): void {
    const currentId = windowActiveTab.get(owner);
    if (currentId === undefined) return;
    windowActiveTab.delete(owner);
    const tab = tabs.get(currentId);
    if (tab !== undefined && tab.attachedWindow === owner) {
      detachTabFromWindow(tab);
    }
  }

  function trackWindow(owner: BrowserWindow): void {
    if (trackedWindows.has(owner)) return;
    trackedWindows.add(owner);
    const wc = owner.webContents;
    wc.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) detachWindowActiveTab(owner);
    });
    wc.on("render-process-gone", () => {
      detachWindowActiveTab(owner);
    });
    owner.on("closed", () => {
      const currentId = windowActiveTab.get(owner);
      windowActiveTab.delete(owner);
      windowViewportSeq.delete(owner);
      if (currentId !== undefined) {
        const tab = tabs.get(currentId);
        if (tab !== undefined && tab.attachedWindow === owner) {
          tab.attachedWindow = null;
          tab.viewVisible = false;
        }
      }
    });
  }

  function syncNavFlags(tab: TabEntry): void {
    if (tab.disposed || tab.view.webContents.isDestroyed()) return;
    const nav = tab.view.webContents.navigationHistory;
    tab.canGoBack = nav.canGoBack();
    tab.canGoForward = nav.canGoForward();
  }

  function resolveTab(tabId?: string, sessionId?: string): TabEntry {
    const sessionBound = sessionId !== undefined ? sessionDefaultTab.get(sessionId) : undefined;
    const id = tabId ?? (sessionBound !== undefined && tabs.has(sessionBound) ? sessionBound : activeTabId);
    if (id === null) {
      throw new BrowserManagerError("platform.browser_not_found", "No browser tab is open");
    }
    const tab = tabs.get(id);
    if (tab === undefined || tab.disposed || tab.view.webContents.isDestroyed()) {
      throw new BrowserManagerError("platform.browser_not_found", `Browser tab not found: ${id}`);
    }
    return tab;
  }

  function isTabVisibleOnScreen(tab: TabEntry): boolean {
    return (
      !tab.disposed &&
      !tab.view.webContents.isDestroyed() &&
      !tab.view.webContents.isCrashed() &&
      tab.attachedWindow !== null &&
      tab.viewVisible &&
      !tab.attachedWindow.isDestroyed() &&
      tab.attachedWindow.isVisible() &&
      !tab.attachedWindow.isMinimized()
    );
  }

  function createTabSync(opts: { readonly ephemeral?: boolean; readonly activate?: boolean } = {}): TabEntry {
    if (disposed) {
      throw new BrowserManagerError("platform.browser_unavailable", "Built-in browser has shut down");
    }
    if (tabs.size >= MAX_TABS) {
      throw new BrowserManagerError("platform.browser_failed", `Maximum number of browser tabs (${MAX_TABS}) reached`);
    }
    const id = newId("brw");
    const ephemeral = opts.ephemeral === true;
    let ephemeralSlot: number | null = null;
    if (ephemeral) {
      const slot = freeEphemeralSlots.shift();
      if (slot === undefined) {
        throw new BrowserManagerError(
          "platform.browser_failed",
          `Maximum number of incognito browser tabs (${MAX_TABS}) reached`,
        );
      }
      ephemeralSlot = slot;
    }
    const partition = ephemeral ? `${EPHEMERAL_PARTITION_PREFIX}${ephemeralSlot}` : BROWSER_PERSIST_PARTITION;
    const targetSession = session.fromPartition(partition);
    ensureSessionGuards(targetSession);

    // Strictly isolated: NO preload, sandboxed renderer, contextIsolation, zero Node/Electron access.
    // Note: `disableDialogs` is false so CDP `Page.javascriptDialogOpening` captures alert/confirm/prompt cleanly.
    const view = new WebContentsView({
      webPreferences: {
        session: targetSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        spellcheck: false,
        plugins: false,
        experimentalFeatures: false,
        enableWebSQL: false,
        disableDialogs: false,
        disableHtmlFullscreenWindowResize: true,
        focusOnNavigation: false,
      },
    });
    view.setBackgroundColor("#ffffff");
    view.setBounds({ ...DEFAULT_VIEW_BOUNDS });

    const wc = view.webContents;
    const cdp = new TabCdpSession(wc, (msg, meta) => log.warn("browser", msg, { tabId: id, ...meta }));
    const refStore = new TabRefStore();
    const diagnostics = new TabDiagnosticsCollector(cdp, () => emitTabsChanged());
    const downloadLedger = new TabDownloadLedger(join(downloadRoot, id));

    // Wire BFCache ref restoration & dialog badge updates on persistent CDP events.
    cdp.onEvent((method, params, sessionId) => {
      if (sessionId !== undefined) return;
      if (method === "Page.frameNavigated" && params.type === "BackForwardCacheRestore") {
        const frame =
          typeof params.frame === "object" && params.frame !== null ? (params.frame as Record<string, unknown>) : null;
        if (frame !== null && (frame.parentId === undefined || frame.parentId === "")) {
          const fid = typeof frame.id === "string" ? frame.id : "";
          const lid = typeof frame.loaderId === "string" ? frame.loaderId : "";
          if (fid !== "" && lid !== "") refStore.restoreFromBfCache(fid, lid);
        }
      } else if (method === "Page.javascriptDialogOpening" || method === "Page.javascriptDialogClosed") {
        emitTabsChanged(true);
      }
    });

    const tab: TabEntry = {
      id,
      view,
      webContentsId: wc.id,
      partition,
      ephemeralSlot,
      targetSession,
      ephemeral,
      createdAt: Date.now(),
      cdp,
      refStore,
      diagnostics,
      downloadLedger,
      url: "about:blank",
      title: "",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      lastError: null,
      pendingBlockReason: null,
      pendingBlockNavSeq: 0,
      navSeq: 0,
      navigationRevision: 0,
      opQueue: Promise.resolve(),
      popupTimestamps: [],
      cachedSnapshot: null,
      attachedWindow: null,
      viewVisible: false,
      disposed: false,
    };
    tabs.set(id, tab);
    tabByWebContentsId.set(wc.id, tab);
    if (opts.activate !== false || activeTabId === null) {
      activeTabId = id;
    }

    // Proactively attach persistent CDP 1.3 debugger so network/console/audits/dialogs are captured from the first load.
    void cdp.ensureAttached().catch((err) => {
      log.warn("browser", "initial CDP attach deferred", {
        tabId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    wc.on("will-attach-webview", (event) => event.preventDefault());
    wc.on("did-attach-webview", (_event, guest) => {
      try {
        guest.close();
      } catch {
        // Ignore already-destroyed guest webContents.
      }
    });
    wc.on("login", (event, _request, _authInfo, callback) => {
      event.preventDefault();
      try {
        callback();
      } catch {
        // Ignore already-settled login callback.
      }
    });
    wc.on("select-client-certificate", (event, _url, _list, callback) => {
      event.preventDefault();
      try {
        (callback as () => void)();
      } catch {
        // Ignore already-settled client-cert callback.
      }
    });
    wc.on("select-bluetooth-device", (event, _devices, callback) => {
      event.preventDefault();
      try {
        callback("");
      } catch {
        // Ignore already-settled Bluetooth picker callback.
      }
    });

    wc.on("will-navigate", (event, url) => {
      const check = validateBrowserUrl(url);
      if (!check.ok) {
        event.preventDefault();
        recordBlocked(tab, url, check.reason, true);
        log.warn("browser", "blocked navigation", { tabId: id, code: check.code });
      }
    });

    wc.on("will-frame-navigate", (event) => {
      if (!event.isMainFrame && (event.url === "about:blank" || event.url === "about:srcdoc")) return;
      const check = validateBrowserUrl(event.url);
      if (!check.ok) {
        event.preventDefault();
        recordBlocked(tab, event.url, check.reason, event.isMainFrame);
        log.warn("browser", "blocked frame navigation", {
          tabId: id,
          code: check.code,
          isMainFrame: event.isMainFrame,
        });
      }
    });

    wc.on("will-redirect", (event, url, _isInPlace, isMainFrame) => {
      const check = validateBrowserUrl(url);
      if (!check.ok) {
        event.preventDefault();
        recordBlocked(tab, url, check.reason, isMainFrame);
        log.warn("browser", "blocked redirect", { tabId: id, code: check.code, isMainFrame });
      }
    });

    wc.setWindowOpenHandler(({ url, disposition }) => {
      if (url === "" || url === "about:blank") return { action: "deny" };
      const check = validateBrowserUrl(url);
      if (!check.ok) {
        recordBlocked(tab, url, check.reason, false);
        return { action: "deny" };
      }
      if (!ALLOWED_POPUP_DISPOSITIONS.has(disposition)) return { action: "deny" };
      const now = Date.now();
      tab.popupTimestamps = tab.popupTimestamps.filter((ts) => now - ts < POPUP_RATE_WINDOW_MS);
      if (tab.popupTimestamps.length >= POPUP_RATE_LIMIT || tabs.size >= MAX_TABS || disposed) {
        log.warn("browser", "rate-limited popup window", { tabId: id });
        return { action: "deny" };
      }
      tab.popupTimestamps.push(now);
      try {
        const popupTab = createTabSync({ ephemeral: tab.ephemeral, activate: false });
        void navigateTab(popupTab, check.url, { waitUntil: "commit", timeoutMs: 15_000, reveal: false }).catch(
          () => {},
        );
      } catch {
        // Tab limit or teardown.
      }
      return { action: "deny" };
    });

    wc.on("console-message", (details) => {
      tab.diagnostics.recordFallbackConsole({
        ts: Date.now(),
        level: normalizeConsoleLevel(details.level),
        message: String(details.message ?? "").slice(0, 2000),
        source: sanitizeDisplayUrl(String(details.sourceId ?? ""), 300),
        line: typeof details.lineNumber === "number" ? details.lineNumber : 0,
      });
    });

    wc.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
      if (!isMainFrame) return;
      if (!isSameDocument) tab.loading = true;
      invalidatePage(tab);
      emitTabsChanged(true);
    });
    wc.on("did-start-loading", () => {
      tab.loading = true;
      tab.lastError = null;
      emitTabsChanged();
    });
    wc.on("did-stop-loading", () => {
      tab.loading = false;
      const liveUrl = wc.getURL();
      if (liveUrl !== "") tab.url = liveUrl;
      tab.title = wc.getTitle();
      syncNavFlags(tab);
      emitTabsChanged();
    });
    wc.on("did-navigate", (_event, url) => {
      invalidatePage(tab);
      tab.url = url;
      tab.lastError = null;
      tab.cdp.clearCrashedFlag();
      syncNavFlags(tab);
      emitTabsChanged();
    });
    wc.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      tab.url = url;
      invalidatePage(tab);
      syncNavFlags(tab);
      emitTabsChanged();
    });
    wc.on("page-title-updated", (_event, title) => {
      tab.title = title;
      emitTabsChanged();
    });
    wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      invalidatePage(tab);
      const message = `${errorDescription} (${errorCode})`;
      tab.loading = false;
      tab.lastError = message;
      tab.diagnostics.recordPageError({
        ts: Date.now(),
        kind: "load",
        url: sanitizeDisplayUrl(validatedURL, 500),
        message,
      });
      emitTabsChanged();
    });
    wc.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit") return;
      const aclHint =
        process.platform === "win32" &&
        details.exitCode === WIN_STATUS_BREAKPOINT_EXIT_CODE &&
        (options.installMode === "portable" || options.installMode === "zip")
          ? text("browser.installHint")
          : "";
      const message = text("browser.processGone", {
        reason: details.reason,
        code: String(details.exitCode),
        hint: aclHint,
      });
      tab.loading = false;
      tab.lastError = message;
      invalidatePage(tab);
      tab.diagnostics.recordPageError({
        ts: Date.now(),
        kind: "crash",
        url: sanitizeDisplayUrl(tab.url, 500),
        message,
      });
      log.warn("browser", "isolated browser tab process gone", {
        tabId: id,
        reason: details.reason,
        exitCode: details.exitCode,
        url: sanitizeDisplayUrl(tab.url, 500),
      });
      emitTabsChanged(true);
    });
    wc.once("destroyed", () => {
      if (!tab.disposed) {
        void closeTab(id).catch(() => {});
      }
    });

    emitTabsChanged(true);
    return tab;
  }

  function createNavigationWaiter(
    tab: TabEntry,
    waitUntil: "commit" | "domcontentloaded" | "load",
    timeoutMs: number,
    signal?: AbortSignal,
  ): { readonly promise: Promise<void>; readonly fail: (err: Error) => void; readonly cancel: () => void } {
    const wc = tab.view.webContents;
    let settled = false;
    let started = false;
    let cleanup = (): void => {};
    let failFn = (_err: Error): void => {};

    const promise = new Promise<void>((resolveWait, rejectWait) => {
      if (wc.isDestroyed()) {
        resolveWait();
        return;
      }
      if (signal?.aborted) {
        rejectWait(new BrowserManagerError("platform.browser_timeout", "Navigation was cancelled"));
        return;
      }
      let abortGraceTimer: ReturnType<typeof setTimeout> | undefined;
      const clearAbortGrace = (): void => {
        if (abortGraceTimer !== undefined) {
          clearTimeout(abortGraceTimer);
          activeTimers.delete(abortGraceTimer);
          abortGraceTimer = undefined;
        }
      };
      const onStartNav = (_event: unknown, _url: string, _isInPlace: boolean, isMainFrame: boolean): void => {
        if (isMainFrame) {
          started = true;
          clearAbortGrace();
        }
      };
      const onCommit = (): void => {
        if (!started) return;
        if (waitUntil === "commit") done();
      };
      const onInPage = (_event: unknown, _url: string, isMainFrame: boolean): void => {
        if (isMainFrame) done();
      };
      const onDom = (): void => {
        if (!started) return;
        if (waitUntil === "domcontentloaded") done();
      };
      const onLoad = (): void => {
        if (!started) return;
        done();
      };
      const expectedNavSeq = tab.navSeq;
      const takeBlockReason = (): string | null => {
        if (tab.pendingBlockReason !== null && tab.pendingBlockNavSeq === expectedNavSeq) {
          const reason = tab.pendingBlockReason;
          tab.pendingBlockReason = null;
          return reason;
        }
        return null;
      };
      const onFail = (_event: unknown, code: number, desc: string, _url: string, isMainFrame: boolean): void => {
        if (!isMainFrame) return;
        if (code === -3) {
          const blocked = takeBlockReason();
          if (blocked !== null) {
            failFn(new BrowserManagerError("platform.browser_blocked", blocked));
            return;
          }
          if (started && abortGraceTimer === undefined) {
            const grace = setTimeout(() => {
              activeTimers.delete(grace);
              abortGraceTimer = undefined;
              const lateBlocked = takeBlockReason();
              if (lateBlocked !== null) {
                failFn(new BrowserManagerError("platform.browser_blocked", lateBlocked));
              } else {
                failFn(new BrowserManagerError("platform.browser_failed", "Navigation was aborted (ERR_ABORTED)"));
              }
            }, 80);
            abortGraceTimer = grace;
            activeTimers.add(grace);
          }
          return;
        }
        failFn(new BrowserManagerError("platform.browser_failed", `Navigation failed: ${desc} (${code})`));
      };
      const onGone = (_event: unknown, details: { reason: string; exitCode?: number }): void => {
        const suffix = typeof details.exitCode === "number" ? ` (${details.exitCode})` : "";
        failFn(new BrowserManagerError("platform.browser_failed", `Renderer process gone: ${details.reason}${suffix}`));
      };
      const onDestroyed = (): void => {
        failFn(new BrowserManagerError("platform.browser_failed", "Browser tab closed during navigation"));
      };
      const onAbort = (): void => {
        failFn(new BrowserManagerError("platform.browser_timeout", "Navigation was cancelled"));
      };
      const timer = setTimeout(() => {
        const blocked = takeBlockReason();
        if (blocked !== null) {
          failFn(new BrowserManagerError("platform.browser_blocked", blocked));
          return;
        }
        failFn(new BrowserManagerError("platform.browser_timeout", `Navigation timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      activeTimers.add(timer);

      cleanup = () => {
        clearTimeout(timer);
        activeTimers.delete(timer);
        if (abortGraceTimer !== undefined) {
          clearTimeout(abortGraceTimer);
          activeTimers.delete(abortGraceTimer);
          abortGraceTimer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
        wc.removeListener("did-start-navigation", onStartNav);
        wc.removeListener("did-navigate", onCommit);
        wc.removeListener("did-navigate-in-page", onInPage);
        wc.removeListener("dom-ready", onDom);
        wc.removeListener("did-finish-load", onLoad);
        wc.removeListener("did-fail-load", onFail);
        wc.removeListener("render-process-gone", onGone);
        wc.removeListener("destroyed", onDestroyed);
      };
      const done = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveWait();
      };
      failFn = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectWait(err);
      };

      wc.on("did-start-navigation", onStartNav);
      wc.on("did-navigate", onCommit);
      wc.on("did-navigate-in-page", onInPage);
      wc.on("dom-ready", onDom);
      wc.on("did-finish-load", onLoad);
      wc.on("did-fail-load", onFail);
      wc.on("render-process-gone", onGone);
      wc.on("destroyed", onDestroyed);
      signal?.addEventListener("abort", onAbort, { once: true });
    });

    return {
      promise,
      fail: failFn,
      cancel: () => {
        if (!settled) {
          settled = true;
          cleanup();
        }
      },
    };
  }

  async function navigateTab(
    tab: TabEntry,
    rawUrl: string,
    opts: {
      readonly waitUntil: "commit" | "domcontentloaded" | "load";
      readonly timeoutMs: number;
      readonly reveal: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<BrowserTabRecordSummary> {
    assertAlive(tab, opts.signal, true);
    const normalized = normalizeBrowserInput(rawUrl);
    const check = validateBrowserUrl(normalized);
    if (!check.ok) {
      recordBlocked(tab, rawUrl, check.reason, true);
      emitTabsChanged(true);
      throw new BrowserManagerError("platform.browser_blocked", check.reason);
    }
    if (check.url !== "about:blank") {
      const dnsReason = await checkHostDnsNotMetadata(tab.targetSession, check.parsed.hostname, check.url);
      if (dnsReason !== null) {
        recordBlocked(tab, check.url, dnsReason, true);
        emitTabsChanged(true);
        throw new BrowserManagerError("platform.browser_blocked", dnsReason);
      }
    }
    assertAlive(tab, opts.signal, true);
    // Accept any blocking `beforeunload` dialog automatically when navigating away.
    if (tab.cdp.currentDialog?.type === "beforeunload") {
      await tab.cdp.handleDialog({ accept: true }).catch(() => {});
    }
    tab.navSeq += 1;
    tab.lastError = null;
    tab.pendingBlockReason = null;
    if (opts.reveal) emitReveal(tab.id);

    if (check.url === "about:blank") {
      await withTimeout(
        tab.view.webContents.loadURL("about:blank").catch((err: unknown) => {
          const errno = (err as { errno?: number } | null)?.errno;
          if (errno === -3) return;
          throw err;
        }),
        Math.min(opts.timeoutMs, 5_000),
        "Timed out loading about:blank",
        opts.signal,
      );
      if (!tab.disposed && !tab.view.webContents.isDestroyed()) {
        tab.url = "about:blank";
        tab.title = "";
        tab.loading = false;
        tab.cachedSnapshot = null;
        syncNavFlags(tab);
      }
      emitTabsChanged(true);
      return summaryOf(tab);
    }

    const waiter = createNavigationWaiter(tab, opts.waitUntil, opts.timeoutMs, opts.signal);
    void tab.view.webContents.loadURL(check.url).catch((error: unknown) => {
      const errno = (error as { errno?: number } | null)?.errno;
      if (errno === -3) {
        if (tab.pendingBlockReason !== null) {
          const reason = tab.pendingBlockReason;
          tab.pendingBlockReason = null;
          waiter.fail(new BrowserManagerError("platform.browser_blocked", reason));
        }
        return;
      }
      const msg = error instanceof Error ? error.message : String(error);
      waiter.fail(new BrowserManagerError("platform.browser_failed", `Failed to load ${check.url}: ${msg}`));
    });
    try {
      await waiter.promise;
    } finally {
      waiter.cancel();
    }
    if (!tab.disposed && !tab.view.webContents.isDestroyed()) {
      const currentUrl = tab.view.webContents.getURL();
      if (currentUrl !== "") tab.url = currentUrl;
      tab.title = tab.view.webContents.getTitle();
      tab.loading = tab.view.webContents.isLoading();
      syncNavFlags(tab);
    }
    void tab.cdp.ensureAttached().catch(() => {});
    emitTabsChanged(true);
    return summaryOf(tab);
  }

  async function closeTab(tabId: string): Promise<{ readonly closed: boolean; readonly activeTabId: string | null }> {
    const tab = tabs.get(tabId);
    if (tab === undefined) return { closed: false, activeTabId };
    tab.disposed = true;
    tabs.delete(tabId);
    tabByWebContentsId.delete(tab.webContentsId);
    for (const [sid, boundTabId] of sessionDefaultTab) {
      if (boundTabId === tabId) sessionDefaultTab.delete(sid);
    }
    detachTabFromWindow(tab);
    if (activeTabId === tabId) {
      const remaining = [...tabs.keys()];
      activeTabId = remaining.length > 0 ? (remaining[remaining.length - 1] ?? null) : null;
    }

    tab.diagnostics.dispose();
    tab.refStore.clear();
    tab.cdp.dispose();
    try {
      rmSync(tab.downloadLedger.downloadDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race if a download file is still releasing its handle.
    }

    const wc = tab.view.webContents;
    if (!wc.isDestroyed()) {
      if (wc.isDevToolsOpened()) {
        try {
          wc.closeDevTools();
        } catch {
          // Ignore DevTools close race.
        }
      }
      await new Promise<void>((resolveDestroyed) => {
        if (wc.isDestroyed()) {
          resolveDestroyed();
          return;
        }
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          activeTimers.delete(timer);
          resolveDestroyed();
        };
        const timer = setTimeout(() => {
          if (!wc.isDestroyed()) {
            try {
              wc.forcefullyCrashRenderer();
            } catch {
              // Ignore teardown race.
            }
          }
          finish();
        }, 1_500);
        activeTimers.add(timer);
        wc.once("destroyed", finish);
        try {
          wc.close();
        } catch {
          finish();
        }
      });
    }
    emitTabsChanged(true);

    if (tab.ephemeral && tab.ephemeralSlot !== null) {
      const slot = tab.ephemeralSlot;
      const recycleSlot = async (): Promise<void> => {
        await wipeSessionCompletely(tab.targetSession);
        if (!freeEphemeralSlots.includes(slot)) {
          freeEphemeralSlots.push(slot);
        }
      };
      if (wc.isDestroyed()) {
        await recycleSlot();
      } else {
        wc.once("destroyed", () => {
          void recycleSlot().catch(() => {});
        });
      }
    }
    return { closed: true, activeTabId };
  }

  async function handleEval(tab: TabEntry, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    assertAlive(tab, signal);
    const expression = parseOptionalString(params, "expression");
    if (expression === undefined || expression.trim() === "") {
      throw new BrowserManagerError("platform.browser_failed", "expression must be a non-empty string");
    }
    if (expression.length > MAX_EVAL_EXPRESSION_CHARS) {
      throw new BrowserManagerError(
        "platform.browser_failed",
        `expression exceeds max length (${MAX_EVAL_EXPRESSION_CHARS} chars)`,
      );
    }
    const args = Array.isArray(params.args) ? params.args : [];
    let serializedArgs: string;
    try {
      serializedArgs = JSON.stringify(args);
    } catch {
      throw new BrowserManagerError("platform.browser_failed", "args must be JSON-serializable");
    }
    if (Buffer.byteLength(serializedArgs, "utf8") > MAX_EVAL_ARGS_BYTES) {
      throw new BrowserManagerError(
        "platform.browser_failed",
        `serialized args exceed max size (${MAX_EVAL_ARGS_BYTES} bytes)`,
      );
    }
    const timeoutMs = Math.max(500, Math.min(10_000, Math.round(parseOptionalNumber(params, "timeoutMs") ?? 5_000)));
    const mode = classifyEvalSyntax(expression);
    const body = mode === "expression" ? `(\n${expression}\n)` : `{\n${expression}\n}`;
    const cdpExpr = `(async () => { const args = ${serializedArgs}; return await (async () => ${body})(); })()`;
    const wc = tab.view.webContents;

    await tab.cdp.ensureAttached();
    const terminateStuckV8 = async (): Promise<void> => {
      if (wc.isDestroyed()) return;
      try {
        await tab.cdp.send("Runtime.terminateExecution", {}, { timeoutMs: 500 });
        return;
      } catch {
        // Fall through to renderer crash recovery.
      }
      try {
        wc.forcefullyCrashRenderer();
      } catch {
        // Ignore teardown race.
      }
    };

    interface CdpEvalResponse {
      readonly result?: {
        readonly type?: string;
        readonly value?: unknown;
        readonly unserializableValue?: string;
        readonly description?: string;
      };
      readonly exceptionDetails?: {
        readonly text?: string;
        readonly exception?: { readonly description?: string; readonly value?: unknown };
      };
    }

    let evalResp: CdpEvalResponse;
    try {
      evalResp = await tab.cdp.send<CdpEvalResponse>(
        "Runtime.evaluate",
        {
          expression: cdpExpr,
          awaitPromise: true,
          returnByValue: true,
          userGesture: false,
          timeout: timeoutMs,
        },
        { timeoutMs: timeoutMs + 500, ...(signal !== undefined ? { signal } : {}) },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout =
        (err instanceof BrowserManagerError && err.code === "platform.browser_timeout") ||
        /execution was terminated|timed out/iu.test(msg);
      if (isTimeout) {
        await terminateStuckV8();
        throw new BrowserManagerError(
          "platform.browser_timeout",
          signal?.aborted ? "Browser operation was cancelled" : "Browser evaluation timed out",
        );
      }
      if (/circular|object reference chain is too long/iu.test(msg)) {
        evalResp = await tab.cdp.send<CdpEvalResponse>(
          "Runtime.evaluate",
          {
            expression: cdpExpr,
            awaitPromise: true,
            returnByValue: false,
            userGesture: false,
            timeout: timeoutMs,
          },
          { timeoutMs: timeoutMs + 500, ...(signal !== undefined ? { signal } : {}) },
        );
      } else {
        throw err instanceof BrowserManagerError
          ? err
          : new BrowserManagerError("platform.browser_failed", `Evaluation failed: ${msg}`);
      }
    }

    assertAlive(tab, signal);
    if (evalResp.exceptionDetails !== undefined) {
      const detail =
        evalResp.exceptionDetails.exception?.description ??
        (evalResp.exceptionDetails.exception?.value !== undefined
          ? String(evalResp.exceptionDetails.exception.value)
          : undefined) ??
        evalResp.exceptionDetails.text ??
        "Uncaught exception";
      if (/execution was terminated/iu.test(detail)) {
        throw new BrowserManagerError("platform.browser_timeout", "Browser evaluation timed out");
      }
      throw new BrowserManagerError("platform.browser_failed", `Evaluation failed: ${detail}`);
    }

    tab.cachedSnapshot = null;
    const r = evalResp.result;
    let raw: string;
    if (r?.unserializableValue !== undefined) {
      raw = r.unserializableValue;
    } else if ((r?.type ?? "unknown") === "undefined") {
      raw = "undefined";
    } else if (r?.value === undefined && r?.description !== undefined) {
      raw = r.description;
    } else {
      try {
        const s = JSON.stringify(r?.value, null, 2);
        raw = typeof s === "string" ? s : String(r?.value);
      } catch {
        raw = r?.description ?? String(r?.value);
      }
    }
    const truncated = raw.length > MAX_EVAL_RESULT_CHARS;
    return {
      tabId: tab.id,
      url: sanitizeDisplayUrl(wc.getURL(), 2048),
      kind: r?.type ?? "unknown",
      result: truncated ? raw.slice(0, MAX_EVAL_RESULT_CHARS) : raw,
      truncated,
    };
  }

  return {
    isIsolatedSession: (target) => isolatedSessions.has(target),

    async setViewport(ownerWindow, request) {
      if (disposed || ownerWindow.isDestroyed()) return {};
      trackWindow(ownerWindow);
      const seq = (windowViewportSeq.get(ownerWindow) ?? 0) + 1;
      windowViewportSeq.set(ownerWindow, seq);

      const previousId = windowActiveTab.get(ownerWindow);
      const previousTab = previousId !== undefined ? tabs.get(previousId) : undefined;
      const targetTab = request.tabId !== null ? tabs.get(request.tabId) : undefined;

      let clipped: { x: number; y: number; width: number; height: number } | null = null;
      if (
        request.bounds !== undefined &&
        Number.isFinite(request.bounds.x) &&
        Number.isFinite(request.bounds.y) &&
        Number.isFinite(request.bounds.width) &&
        Number.isFinite(request.bounds.height)
      ) {
        const left = Math.max(0, Math.round(request.bounds.x));
        const top = Math.max(0, Math.round(request.bounds.y));
        const right = Math.round(request.bounds.x + request.bounds.width);
        const bottom = Math.round(request.bounds.y + request.bounds.height);
        const width = right - left;
        const height = bottom - top;
        if (width >= 10 && height >= 10) {
          clipped = { x: left, y: top, width, height };
        }
      }

      const shouldShow =
        request.visible &&
        ownerWindow.isVisible() &&
        targetTab !== undefined &&
        !targetTab.disposed &&
        clipped !== null;

      if (!shouldShow) {
        const snapTarget = request.tabId !== null ? targetTab : previousTab;
        const canCapture =
          request.captureSnapshot === true &&
          snapTarget &&
          !snapTarget.disposed &&
          !snapTarget.view.webContents.isDestroyed() &&
          !snapTarget.view.webContents.isCrashed() &&
          !snapTarget.loading &&
          snapTarget.attachedWindow === ownerWindow &&
          snapTarget.viewVisible;
        const navigationRevision = snapTarget?.navigationRevision;
        // Capture the currently composited viewport before hiding it. The offscreen CDP path requires
        // multiple asynchronous steps and can wait for a new frame after the view is already hidden.
        const capture =
          canCapture && snapTarget
            ? withTimeout(
                snapTarget.view.webContents.capturePage(),
                OCCLUSION_CAPTURE_TIMEOUT_MS,
                "Viewport capture timed out",
              )
            : null;
        if (previousTab !== undefined) {
          if (request.tabId !== previousTab.id && request.captureSnapshot !== true) detachTabFromWindow(previousTab);
          else if (previousTab.viewVisible) {
            try {
              previousTab.view.setVisible(false);
            } catch {
              detachTabFromWindow(previousTab);
            }
            previousTab.viewVisible = false;
          }
        }
        if (!capture || !snapTarget || navigationRevision === undefined) return {};
        // A hidden or destroyed surface can legitimately have no frame available.
        const captured = await capture.catch(() => null);
        if (
          disposed ||
          ownerWindow.isDestroyed() ||
          windowViewportSeq.get(ownerWindow) !== seq ||
          snapTarget.disposed ||
          snapTarget.attachedWindow !== ownerWindow ||
          snapTarget.loading ||
          snapTarget.navigationRevision !== navigationRevision
        )
          return {};
        if (!captured || captured.isEmpty()) return cachedViewport(snapTarget);
        const { width, height } = captured.getSize();
        const dataBase64 = captured.toPNG().toString("base64");
        snapTarget.cachedSnapshot = {
          url: snapTarget.url,
          mimeType: "image/png",
          dataBase64,
          width,
          height,
          capturedAt: Date.now(),
        };
        return cachedViewport(snapTarget);
      }

      if (previousTab !== undefined && previousTab.id !== targetTab.id) {
        detachTabFromWindow(previousTab);
      }
      if (targetTab.attachedWindow !== null && targetTab.attachedWindow !== ownerWindow) {
        if (targetTab.attachedWindow.isFocused() && !ownerWindow.isFocused()) {
          return cachedViewport(targetTab);
        }
        detachTabFromWindow(targetTab);
      }
      if (targetTab.attachedWindow !== ownerWindow) {
        ownerWindow.contentView.addChildView(targetTab.view);
        targetTab.attachedWindow = ownerWindow;
        windowActiveTab.set(ownerWindow, targetTab.id);
      }
      if (clipped !== null) targetTab.view.setBounds(clipped);
      if (!targetTab.viewVisible) {
        targetTab.view.setVisible(true);
        targetTab.viewVisible = true;
      }
      return {};
    },

    focusView(ownerWindow, tabId) {
      if (disposed || ownerWindow.isDestroyed()) return;
      const tab = tabs.get(tabId);
      if (tab === undefined || tab.disposed || tab.attachedWindow !== ownerWindow) return;
      if (!tab.view.webContents.isDestroyed()) {
        tab.view.webContents.focus();
      }
    },

    async handleCall(action, params, signal) {
      if (disposed) {
        throw new BrowserManagerError("platform.browser_unavailable", "Built-in browser has shut down");
      }
      if (signal?.aborted) {
        throw new BrowserManagerError("platform.browser_timeout", "Browser operation was cancelled");
      }
      switch (action) {
        case "listTabs":
          return statePayload();

        case "createTab": {
          const rawUrl = parseOptionalString(params, "url");
          const sessionId = parseOptionalString(params, "sessionId");
          const ephemeral = parseOptionalBoolean(params, "ephemeral") === true;
          const activate = parseOptionalBoolean(params, "activate") !== false;
          const reveal = parseOptionalBoolean(params, "reveal") !== false;
          if (rawUrl !== undefined && rawUrl.trim() !== "") {
            const check = validateBrowserUrl(normalizeBrowserInput(rawUrl));
            if (!check.ok) {
              throw new BrowserManagerError("platform.browser_blocked", check.reason);
            }
          }
          const tab = createTabSync({ ephemeral, activate });
          if (sessionId !== undefined) sessionDefaultTab.set(sessionId, tab.id);
          if (rawUrl !== undefined && rawUrl.trim() !== "" && rawUrl.trim() !== "about:blank") {
            try {
              const summary = await runTabSerial(tab, () =>
                navigateTab(tab, rawUrl, {
                  waitUntil: "load",
                  timeoutMs: 15_000,
                  reveal,
                  ...(signal !== undefined ? { signal } : {}),
                }),
              );
              return { tab: summary, activeTabId };
            } catch (err) {
              await closeTab(tab.id).catch(() => {});
              throw err;
            }
          }
          if (reveal) emitReveal(tab.id);
          return { tab: summaryOf(tab), activeTabId };
        }

        case "activateTab": {
          const sessionId = parseOptionalString(params, "sessionId");
          const tab = resolveTab(parseOptionalString(params, "tabId"), sessionId);
          activeTabId = tab.id;
          if (sessionId !== undefined) sessionDefaultTab.set(sessionId, tab.id);
          emitTabsChanged(true);
          if (parseOptionalBoolean(params, "reveal") === true) emitReveal(tab.id);
          return { tab: summaryOf(tab), activeTabId };
        }

        case "closeTab": {
          const sessionId = parseOptionalString(params, "sessionId");
          const sessionBound = sessionId !== undefined ? sessionDefaultTab.get(sessionId) : undefined;
          const tabId =
            parseOptionalString(params, "tabId") ??
            (sessionBound !== undefined && tabs.has(sessionBound) ? sessionBound : activeTabId);
          if (tabId === null) return { closed: false, activeTabId: null };
          return closeTab(tabId);
        }

        case "clearData": {
          const requestedTabId = parseOptionalString(params, "tabId");
          let targetSession: Session;
          if (requestedTabId !== undefined) {
            targetSession = resolveTab(requestedTabId).targetSession;
          } else if (activeTabId !== null && tabs.get(activeTabId)?.ephemeral === true) {
            targetSession = (tabs.get(activeTabId) as TabEntry).targetSession;
          } else {
            targetSession = session.fromPartition(BROWSER_PERSIST_PARTITION);
            ensureSessionGuards(targetSession);
          }
          await wipeSessionCompletely(targetSession);
          for (const t of tabs.values()) {
            if (t.targetSession === targetSession) invalidatePage(t);
          }
          emitTabsChanged(true);
          return { cleared: true };
        }

        case "openDevTools": {
          const tab = resolveTab(parseOptionalString(params, "tabId"));
          tab.view.webContents.openDevTools({ mode: "detach" });
          return { opened: true, tabId: tab.id };
        }

        case "navigate": {
          const navAction = parseOptionalString(params, "action") ?? "goto";
          const rawUrl = parseOptionalString(params, "url");
          const rawWait = parseOptionalString(params, "waitUntil");
          const waitUntil: "commit" | "domcontentloaded" | "load" =
            rawWait === "commit" || rawWait === "domcontentloaded" || rawWait === "load" ? rawWait : "load";
          const timeoutMs = Math.max(
            1_000,
            Math.min(30_000, Math.round(parseOptionalNumber(params, "timeoutMs") ?? 15_000)),
          );
          const reveal = parseOptionalBoolean(params, "reveal") !== false;
          const requestedTabId = parseOptionalString(params, "tabId");
          const sessionId = parseOptionalString(params, "sessionId");

          if (navAction === "goto") {
            if (rawUrl === undefined || rawUrl.trim() === "") {
              throw new BrowserManagerError("platform.browser_failed", "navigate goto requires a url");
            }
            const check = validateBrowserUrl(normalizeBrowserInput(rawUrl));
            if (!check.ok) {
              throw new BrowserManagerError("platform.browser_blocked", check.reason);
            }
            const sessionBound = sessionId !== undefined ? sessionDefaultTab.get(sessionId) : undefined;
            const autoCreated =
              requestedTabId === undefined &&
              !(sessionBound !== undefined && tabs.has(sessionBound)) &&
              !(activeTabId !== null && tabs.has(activeTabId));
            const tab =
              requestedTabId !== undefined
                ? resolveTab(requestedTabId, sessionId)
                : sessionBound !== undefined && tabs.has(sessionBound)
                  ? (tabs.get(sessionBound) as TabEntry)
                  : activeTabId !== null && tabs.has(activeTabId)
                    ? (tabs.get(activeTabId) as TabEntry)
                    : createTabSync({ activate: true });
            if (sessionId !== undefined) sessionDefaultTab.set(sessionId, tab.id);
            try {
              const summary = await runTabSerial(tab, () =>
                navigateTab(tab, rawUrl, {
                  waitUntil,
                  timeoutMs,
                  reveal,
                  ...(signal !== undefined ? { signal } : {}),
                }),
              );
              return { tab: summary, activeTabId };
            } catch (err) {
              if (autoCreated) {
                await closeTab(tab.id).catch(() => {});
              }
              throw err;
            }
          }

          const tab = resolveTab(requestedTabId, sessionId);
          return runTabSerial(tab, async () => {
            const wc = tab.view.webContents;
            tab.navSeq += 1;
            tab.pendingBlockReason = null;
            if (navAction === "back") {
              if (wc.navigationHistory.canGoBack()) {
                const waiter = createNavigationWaiter(tab, waitUntil, timeoutMs, signal);
                wc.navigationHistory.goBack();
                try {
                  await waiter.promise;
                } finally {
                  waiter.cancel();
                }
              }
            } else if (navAction === "forward") {
              if (wc.navigationHistory.canGoForward()) {
                const waiter = createNavigationWaiter(tab, waitUntil, timeoutMs, signal);
                wc.navigationHistory.goForward();
                try {
                  await waiter.promise;
                } finally {
                  waiter.cancel();
                }
              }
            } else if (navAction === "reload") {
              const waiter = createNavigationWaiter(tab, waitUntil, timeoutMs, signal);
              wc.reload();
              try {
                await waiter.promise;
              } finally {
                waiter.cancel();
              }
            } else if (navAction === "stop") {
              wc.stop();
              tab.loading = false;
            } else {
              throw new BrowserManagerError("platform.browser_failed", `Unsupported navigate action: ${navAction}`);
            }
            if (!tab.disposed && !wc.isDestroyed()) {
              const liveUrl = wc.getURL();
              if (liveUrl !== "") tab.url = liveUrl;
              tab.title = wc.getTitle();
              tab.loading = wc.isLoading();
              syncNavFlags(tab);
            }
            emitTabsChanged(true);
            return { tab: summaryOf(tab), activeTabId };
          });
        }

        case "snapshot": {
          const tab = resolveTab(parseOptionalString(params, "tabId"), parseOptionalString(params, "sessionId"));
          return runTabSerial(tab, async () => {
            assertAlive(tab, signal);
            const includeAxTree = parseOptionalBoolean(params, "includeAxTree") !== false;
            const includeText = parseOptionalBoolean(params, "includeText") !== false;
            const includeCursorInteractive = parseOptionalBoolean(params, "includeCursorInteractive") !== false;
            const includeIframes = parseOptionalBoolean(params, "includeIframes") !== false;
            const modalScope = parseOptionalBoolean(params, "modalScope") !== false;
            const full = parseOptionalBoolean(params, "full") === true;
            const selector = parseOptionalString(params, "selector");
            const maxNodes = Math.max(10, Math.min(400, Math.round(parseOptionalNumber(params, "maxNodes") ?? 160)));
            const maxTextChars = Math.max(
              200,
              Math.min(32_000, Math.round(parseOptionalNumber(params, "maxTextChars") ?? 8_000)),
            );
            return captureUnifiedSnapshot({
              tabId: tab.id,
              cdp: tab.cdp,
              refStore: tab.refStore,
              includeAxTree,
              includeText,
              includeCursorInteractive,
              includeIframes,
              modalScope,
              full,
              ...(selector !== undefined && selector !== "" ? { selector } : {}),
              maxNodes,
              maxTextChars,
              ...(signal !== undefined ? { signal } : {}),
            });
          });
        }

        case "act": {
          const tab = resolveTab(parseOptionalString(params, "tabId"), parseOptionalString(params, "sessionId"));
          return runTabSerial(tab, async () => {
            assertAlive(tab, signal);
            const kind = parseOptionalString(params, "kind") ?? "";
            const isReadOnlyAct = kind === "wait" || kind === "scroll" || kind === "hover" || kind === "downloads";
            const expectedOrigin = parseOptionalString(params, "expectedOrigin");
            const approvedPersistent = parseOptionalBoolean(params, "approvedPersistent");
            const wc = tab.view.webContents;
            if (!isReadOnlyAct && expectedOrigin !== undefined) {
              const liveRaw = wc.getURL() || tab.url;
              let liveOrigin: string | null = null;
              if (liveRaw === "" || liveRaw === "about:blank") {
                liveOrigin = "about:blank";
              } else {
                try {
                  const parsedLive = new URL(liveRaw);
                  liveOrigin =
                    parsedLive.protocol === "http:" || parsedLive.protocol === "https:" ? parsedLive.origin : null;
                } catch {
                  liveOrigin = null;
                }
              }
              if (liveOrigin !== expectedOrigin) {
                throw new BrowserManagerError(
                  "platform.browser_blocked",
                  `Browser tab origin changed from "${expectedOrigin}" to "${liveOrigin ?? liveRaw}" after approval; re-snapshot and confirm again.`,
                );
              }
              if (!tab.ephemeral && approvedPersistent === false && liveOrigin !== "about:blank") {
                const liveHost = new URL(liveRaw).hostname.replace(/^\[|\]$/gu, "").toLowerCase();
                const isLocal =
                  liveHost === "localhost" ||
                  liveHost.endsWith(".localhost") ||
                  liveHost === "127.0.0.1" ||
                  liveHost === "::1";
                if (!isLocal) {
                  throw new BrowserManagerError(
                    "platform.browser_blocked",
                    `Refusing unconfirmed mutation (${kind}) on persistent non-local origin "${liveOrigin}".`,
                  );
                }
              }
            }
            return executeBrowserAction({
              wc,
              cdp: tab.cdp,
              refStore: tab.refStore,
              downloadLedger: tab.downloadLedger,
              params,
              invalidateSnapshot: () => {
                tab.cachedSnapshot = null;
              },
              ...(signal !== undefined ? { signal } : {}),
            });
          });
        }

        case "eval": {
          const tab = resolveTab(parseOptionalString(params, "tabId"), parseOptionalString(params, "sessionId"));
          return runTabSerial(tab, () => handleEval(tab, params, signal));
        }

        case "diagnostics": {
          const tab = resolveTab(parseOptionalString(params, "tabId"), parseOptionalString(params, "sessionId"));
          const reqId = parseOptionalNumber(params, "requestId");
          if (reqId !== undefined) {
            const detail = await tab.diagnostics.getNetworkDetail(Math.round(reqId), signal);
            if (detail === null) {
              throw new BrowserManagerError("platform.browser_not_found", `Network request #${reqId} not found`);
            }
            return {
              tabId: tab.id,
              url: sanitizeDisplayUrl(tab.url, 2048),
              consoleLogs: [],
              networkErrors: [],
              pageErrors: [],
              requestDetail: detail,
              navigationRevision: tab.navigationRevision,
              summary: tab.diagnostics.getCurrentSummary(),
            };
          }
          const clear = parseOptionalBoolean(params, "clear") === true;
          const level = parseOptionalString(params, "level");
          const navigationIndex = parseOptionalNumber(params, "navigationIndex");
          const includeRequests = parseOptionalBoolean(params, "includeRequests") === true;
          const includeAudits = parseOptionalBoolean(params, "includeAudits") === true;
          const res = tab.diagnostics.readSnapshot({
            tabId: tab.id,
            url: tab.url,
            ...(level !== undefined ? { level } : {}),
            ...(navigationIndex !== undefined ? { navigationIndex } : {}),
            includeRequests,
            includeAudits,
            clear,
          });
          if (clear) {
            tab.lastError = null;
            emitTabsChanged(true);
          }
          const dlg = tab.cdp.currentDialog;
          return {
            ...res,
            navigationRevision: tab.navigationRevision,
            ...(dlg !== null ? { pendingDialog: { type: dlg.type, message: dlg.message } } : {}),
            downloads: tab.downloadLedger.list(),
          };
        }

        case "screenshot": {
          const tab = resolveTab(parseOptionalString(params, "tabId"), parseOptionalString(params, "sessionId"));
          return runTabSerial(tab, async () => {
            const rawFmt = parseOptionalString(params, "format");
            const format = rawFmt === "jpeg" ? "jpeg" : "png";
            const quality = Math.max(20, Math.min(100, Math.round(parseOptionalNumber(params, "quality") ?? 85)));
            const fullPage = parseOptionalBoolean(params, "fullPage") === true;
            const ref = parseOptionalString(params, "ref");
            const selector = parseOptionalString(params, "selector");
            const annotate = parseOptionalBoolean(params, "annotate") === true;
            const navigationRevision = tab.navigationRevision;
            const { snapshot, cached, annotations } = await captureBrowserScreenshot({
              wc: tab.view.webContents,
              cdp: tab.cdp,
              refStore: tab.refStore,
              currentUrl: tab.url,
              cachedSnapshot: tab.cachedSnapshot,
              isVisibleOnScreen: isTabVisibleOnScreen(tab),
              format,
              quality,
              fullPage,
              ...(ref !== undefined ? { ref } : {}),
              ...(selector !== undefined ? { selector } : {}),
              annotate,
              timeoutMs: LIVE_CAPTURE_TIMEOUT_MS,
              ...(signal !== undefined ? { signal } : {}),
            });
            assertAlive(tab, signal);
            if (tab.navigationRevision !== navigationRevision || tab.url !== snapshot.url)
              throw new BrowserManagerError("platform.browser_failed", "The page changed during screenshot capture");
            if (!fullPage && ref === undefined && selector === undefined && !annotate && !cached) {
              tab.cachedSnapshot = snapshot;
            }
            return {
              tabId: tab.id,
              url: sanitizeDisplayUrl(snapshot.url, 2048),
              title: tab.title,
              dataBase64: snapshot.dataBase64,
              mimeType: snapshot.mimeType,
              width: snapshot.width,
              height: snapshot.height,
              ...(snapshot.viewportCssWidth !== undefined ? { viewportCssWidth: snapshot.viewportCssWidth } : {}),
              ...(snapshot.viewportCssHeight !== undefined ? { viewportCssHeight: snapshot.viewportCssHeight } : {}),
              ...(snapshot.devicePixelRatio !== undefined ? { devicePixelRatio: snapshot.devicePixelRatio } : {}),
              cached,
              ...(annotations !== undefined ? { annotations } : {}),
            };
          });
        }

        case "setProxy": {
          const rawMode = parseOptionalString(params, "mode");
          const rawUrl = parseOptionalString(params, "url")?.trim() ?? "";
          const rawNoProxy = parseOptionalString(params, "noProxy")?.trim() ?? "";
          if (rawMode === "direct") {
            currentProxy = { mode: "direct" };
          } else if (rawMode === "custom" && rawUrl !== "") {
            currentProxy =
              rawNoProxy !== ""
                ? { mode: "custom", url: rawUrl, noProxy: rawNoProxy }
                : { mode: "custom", url: rawUrl };
          } else {
            currentProxy = rawNoProxy !== "" ? { mode: "system", noProxy: rawNoProxy } : { mode: "system" };
          }
          options.onProxyChanged?.(currentProxy);
          await Promise.all(
            [...liveSessions].map((sess) => {
              sessionDnsCaches.get(sess)?.clear();
              return applyProxyToSession(sess);
            }),
          );
          return { ok: true, mode: currentProxy.mode };
        }

        default:
          throw new BrowserManagerError("platform.browser_failed", `Unknown browser action: ${action}`);
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      sessionDefaultTab.clear();
      notifyTimer = undefined;
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers.clear();
      for (const tab of [...tabs.values()]) {
        tab.disposed = true;
        detachTabFromWindow(tab);
        tab.diagnostics.dispose();
        tab.refStore.clear();
        tab.cdp.dispose();
        try {
          rmSync(tab.downloadLedger.downloadDir, { recursive: true, force: true });
        } catch {
          // Ignore teardown cleanup error.
        }
        const wc = tab.view.webContents;
        if (!wc.isDestroyed()) {
          if (wc.isDevToolsOpened()) {
            try {
              wc.closeDevTools();
            } catch {
              // Ignore teardown error.
            }
          }
          try {
            wc.close();
          } catch {
            // Ignore teardown error.
          }
        }
      }
      tabs.clear();
      tabByWebContentsId.clear();
      activeTabId = null;
    },
  };
}
