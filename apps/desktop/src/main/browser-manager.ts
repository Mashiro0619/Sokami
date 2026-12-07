// Main-process controller for Sokami's isolated built-in browser (`WebContentsView`).
// Security boundary: dedicated Electron partition (`persist:sokami-browser` or pooled ephemeral slots), NO preload
// (`window.sokami` is never exposed), strict protocol/metadata/DNS-rebinding guard, subframe & popup containment,
// all OS/device/clipboard/login/cert permissions denied, and cached snapshots before occlusion detach.

import { Script } from "node:vm";
import { newId } from "@sokami/contracts";
import type { BrowserViewportRequest, BrowserViewportResult } from "@sokami/desktop-native/bridge";
import type { PlatformErrorCode } from "@sokami/host-platform/protocol";
import { type BrowserWindow, nativeImage, type Session, session, WebContentsView } from "electron";
import {
  formatCompactAxTree,
  isAllowedBrowserRequest,
  isBlockedMetadataIp,
  isIpLiteralHost,
  isPureDirectProxyResult,
  isSensitiveInternalHostname,
  normalizeBrowserInput,
  type RawAxNode,
  sanitizeDisplayUrl,
  validateBrowserUrl,
} from "./browser-url.ts";
import type { MainLog } from "./log.ts";

export const BROWSER_PERSIST_PARTITION = "persist:sokami-browser";
const EPHEMERAL_PARTITION_PREFIX = "sokami-browser-ephemeral-slot-";
const MAX_TABS = 12;
const MAX_CONSOLE_LOGS = 200;
const MAX_NETWORK_ERRORS = 100;
const MAX_PAGE_ERRORS = 50;
const MAX_SNAPSHOT_REFS = 150;
const MAX_EVAL_EXPRESSION_CHARS = 16_384;
const MAX_EVAL_ARGS_BYTES = 128 * 1024;
const MAX_EVAL_RESULT_CHARS = 32_768;
const ISOLATED_REF_WORLD_ID = 1;
const LIVE_CAPTURE_TIMEOUT_MS = 2_500;
const OCCLUSION_CAPTURE_TIMEOUT_MS = 1_200;
const DNS_RESOLVE_TIMEOUT_MS = 3_000;
const DNS_CACHE_ALLOW_TTL_MS = 15_000;
const DNS_CACHE_BLOCK_TTL_MS = 2_000;
const DEFAULT_VIEW_BOUNDS = { x: 0, y: 0, width: 1280, height: 800 } as const;
const WIN_STATUS_BREAKPOINT_EXIT_CODE = -2147483645;
const POPUP_RATE_WINDOW_MS = 10_000;
const POPUP_RATE_LIMIT = 3;
const ALLOWED_POPUP_DISPOSITIONS = new Set(["foreground-tab", "background-tab", "new-window"]);

export class BrowserManagerError extends Error {
  readonly code: PlatformErrorCode;
  constructor(code: PlatformErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface BrowserTabRecordSummary {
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

export interface BrowserConsoleEntry {
  readonly ts: number;
  readonly level: "error" | "warning" | "info" | "debug";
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

interface CachedSnapshot {
  readonly url: string;
  readonly dataBase64: string;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
  readonly capturedAt: number;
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
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  lastError: string | null;
  pendingBlockReason: string | null;
  pendingBlockNavSeq: number;
  navSeq: number;
  opQueue: Promise<void>;
  popupTimestamps: number[];
  consoleLogs: BrowserConsoleEntry[];
  networkErrors: BrowserNetworkErrorEntry[];
  pageErrors: BrowserPageErrorEntry[];
  cachedSnapshot: CachedSnapshot | null;
  attachedWindow: BrowserWindow | null;
  viewVisible: boolean;
  axQueue: Promise<void>;
  disposed: boolean;
}

export interface BrowserManager {
  /** Returns true when `target` is an isolated built-in browser partition (not the app's `defaultSession`). */
  isIsolatedSession(target: Session): boolean;
  /** Synchronizes native `WebContentsView` attachment/bounds for `ownerWindow` and optionally captures occlusion image. */
  setViewport(ownerWindow: BrowserWindow, request: BrowserViewportRequest): Promise<BrowserViewportResult>;
  /** Moves keyboard focus to the attached `WebContentsView` for `tabId`. */
  focusView(ownerWindow: BrowserWindow, tabId: string): void;
  /** Handles a Host `platform/browser/call` request with optional cancellation signal. */
  handleCall(action: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  /** Detaches all views, detaches CDP debuggers, destroys all isolated `WebContents`, and clears timers. */
  dispose(): void;
}

export interface BrowserManagerOptions {
  readonly log: MainLog;
  /** Desktop distribution layout (`nsis`, `portable`, `zip`, `unpackaged`) used for crash diagnostics. */
  readonly installMode?: string;
  /** Forwards `tabsChanged` / `reveal` events to the active Host process over the platform connection. */
  readonly onEvent: (event: string, payload: unknown) => void;
}

function pushRing<T>(arr: T[], item: T, max: number): void {
  arr.push(item);
  if (arr.length > max) {
    arr.splice(0, arr.length - max);
  }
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

function parseKeyCombo(raw: string): {
  readonly keyCode: string;
  readonly modifiers: ("shift" | "control" | "alt" | "meta")[];
} {
  const parts = raw
    .split("+")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const modifiers: ("shift" | "control" | "alt" | "meta")[] = [];
  const main = parts.pop() ?? "Enter";
  for (const mod of parts) {
    const lower = mod.toLowerCase();
    if (lower === "ctrl" || lower === "control") modifiers.push("control");
    else if (lower === "shift") modifiers.push("shift");
    else if (lower === "alt" || lower === "option") modifiers.push("alt");
    else if (lower === "meta" || lower === "cmd" || lower === "command") modifiers.push("meta");
  }
  const normalized = main === " " || main.toLowerCase() === "space" ? "Space" : main;
  return { keyCode: normalized, modifiers };
}

/** Pre-parses JS syntax without executing so `handleEval` never double-executes expressions throwing runtime SyntaxError. */
function classifyEvalSyntax(expression: string): "expression" | "block" {
  try {
    new Script(`(async (args) => (\n${expression}\n))`);
    return "expression";
  } catch {
    return "block";
  }
}

async function wipeSessionCompletely(targetSession: Session): Promise<void> {
  await targetSession.clearStorageData().catch(() => {});
  await targetSession.clearCache().catch(() => {});
  await targetSession.clearAuthCache().catch(() => {});
  await targetSession.clearHostResolverCache().catch(() => {});
  await targetSession.clearCodeCaches({}).catch(() => {});
}

const SENSITIVE_FIELD_HELPER_JS = `
  const SENSITIVE_AC = new Set([
    'current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year'
  ]);
  function isSensitiveEl(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' && (el.type || '').toLowerCase() === 'password') return true;
    const ac = String(el.getAttribute('autocomplete') || '').toLowerCase().trim().split(/\\s+/);
    for (const tok of ac) {
      if (SENSITIVE_AC.has(tok)) return true;
    }
    try {
      const style = window.getComputedStyle(el);
      const sec = style.getPropertyValue('-webkit-text-security') || style.webkitTextSecurity || 'none';
      if (sec && sec !== 'none') return true;
    } catch {}
    return false;
  }
  function derefEl(refStr) {
    const m = /^@?e(\\d+)$/i.exec(String(refStr || '').trim());
    if (!m) return { ok: false, reason: 'Invalid element ref: ' + refStr };
    const refs = globalThis.__sokamiBrowserRefs;
    if (!Array.isArray(refs)) return { ok: false, reason: 'No snapshot refs cached yet; call browser_snapshot first.' };
    const slot = refs[Number(m[1]) - 1];
    const el = slot && typeof slot.deref === 'function' ? slot.deref() : null;
    if (!el || !el.isConnected) return { ok: false, reason: 'Element ref ' + refStr + ' is stale; call browser_snapshot again.' };
    return { ok: true, el };
  }
  function safeQuery(root, sel) {
    try {
      return { ok: true, el: root.querySelector(sel) };
    } catch (err) {
      return { ok: false, reason: 'Invalid CSS selector: ' + String(err) };
    }
  }
`;

/** Builds an isolated-world script collecting WeakRef interactive refs (`@e1..@eN`) and password-redacted text. */
function buildSnapshotScript(options: {
  readonly includeText: boolean;
  readonly selector?: string;
  readonly maxRefs: number;
  readonly maxTextChars: number;
}): string {
  const cfg = JSON.stringify(options);
  return `(() => {
    ${SENSITIVE_FIELD_HELPER_JS}
    const cfg = ${cfg};
    const SELECTOR = [
      'a[href]',
      'button',
      'input:not([type="hidden"])',
      'textarea',
      'select',
      'summary',
      '[role="button"]',
      '[role="link"]',
      '[role="textbox"]',
      '[role="searchbox"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="switch"]',
      '[role="tab"]',
      '[role="combobox"]',
      '[role="menuitem"]',
      '[contenteditable="true"]',
      '[contenteditable=""]'
    ].join(',');
    let scopeRoot = document;
    if (cfg.selector) {
      const q = safeQuery(document, cfg.selector);
      if (!q.ok) return { error: q.reason };
      scopeRoot = q.el;
    }
    const refs = [];
    const items = [];
    if (scopeRoot) {
      const seen = new Set();
      const candidates = scopeRoot.querySelectorAll(SELECTOR);
      for (const el of candidates) {
        if (items.length >= cfg.maxRefs) break;
        if (seen.has(el)) continue;
        seen.add(el);
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) continue;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        const idx = refs.length;
        refs.push(new WeakRef(el));
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || (
          tag === 'a' ? 'link' :
          tag === 'button' ? 'button' :
          tag === 'textarea' ? 'textbox' :
          tag === 'select' ? 'combobox' :
          tag === 'input' ? (el.type || 'textbox') : tag
        );
        const sensitive = isSensitiveEl(el);
        let label = el.getAttribute('aria-label') || '';
        if (!label && el.id) {
          const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl) label = lbl.textContent || '';
        }
        if (!label) label = el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || '';
        if (!label && !sensitive && tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
          label = el.innerText || el.textContent || '';
        }
        label = String(label).replace(/\\s+/g, ' ').trim().slice(0, 120);
        let value = '';
        if (sensitive) {
          const hasVal = (tag === 'input' || tag === 'textarea' || tag === 'select')
            ? Boolean(el.value)
            : Boolean((el.textContent || '').trim());
          value = hasVal ? '[redacted]' : '';
        } else if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          value = String(el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
        }
        const entry = {
          ref: '@e' + (idx + 1),
          tag,
          role,
          name: label,
          rect: {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height)
          }
        };
        if (value) entry.value = value;
        if (tag === 'a' && el.href) entry.href = String(el.href).replace(/\\/\\/[^/@\\s]+@/, '//[redacted]@').slice(0, 200);
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') entry.disabled = true;
        if (typeof el.checked === 'boolean' && (el.type === 'checkbox' || el.type === 'radio')) entry.checked = el.checked;
        if (el.getAttribute('aria-checked') === 'true') entry.checked = true;
        if (el.getAttribute('aria-expanded') === 'true') entry.expanded = true;
        items.push(entry);
      }
    }
    globalThis.__sokamiBrowserRefs = refs;
    let text = '';
    let textTruncated = false;
    if (cfg.includeText) {
      const target = cfg.selector ? scopeRoot : document.body;
      if (target) {
        // Walk visible text nodes skipping masked (-webkit-text-security) & sensitive subtrees.
        const chunks = [];
        const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT, {
          acceptNode(node) {
            const parent = node.parentElement;
            if (!parent) return NodeFilter.FILTER_REJECT;
            const pTag = parent.tagName.toLowerCase();
            if (pTag === 'script' || pTag === 'style' || pTag === 'noscript' || pTag === 'template') {
              return NodeFilter.FILTER_REJECT;
            }
            let cur = parent;
            while (cur && cur !== target.parentElement) {
              if (isSensitiveEl(cur)) return NodeFilter.FILTER_REJECT;
              if (cur.hasAttribute('hidden')) return NodeFilter.FILTER_REJECT;
              const cst = window.getComputedStyle(cur);
              if (cst.display === 'none' || cst.visibility === 'hidden' || cst.opacity === '0') {
                return NodeFilter.FILTER_REJECT;
              }
              cur = cur.parentElement;
            }
            return NodeFilter.FILTER_ACCEPT;
          }
        });
        let total = 0;
        let curNode;
        while ((curNode = walker.nextNode())) {
          const piece = String(curNode.nodeValue || '').replace(/[ \\t]+/g, ' ').trim();
          if (!piece) continue;
          chunks.push(piece);
          total += piece.length + 1;
          if (total > cfg.maxTextChars + 256) {
            textTruncated = true;
            break;
          }
        }
        const joined = chunks.join('\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
        if (joined.length > cfg.maxTextChars) {
          text = joined.slice(0, cfg.maxTextChars);
          textTruncated = true;
        } else {
          text = joined;
        }
      }
    }
    return {
      url: location.href,
      title: document.title || '',
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY)
      },
      selectorFound: cfg.selector ? Boolean(scopeRoot) : true,
      elements: items,
      text,
      textTruncated
    };
  })()`;
}

/** Creates the singleton isolated built-in browser controller in the Electron main process. */
export function createBrowserManager(options: BrowserManagerOptions): BrowserManager {
  const { log, onEvent } = options;
  const tabs = new Map<string, TabEntry>();
  const tabByWebContentsId = new Map<number, TabEntry>();
  const guardedSessions = new WeakSet<Session>();
  const isolatedSessions = new WeakSet<Session>();
  const sessionDnsCaches = new WeakMap<Session, Map<string, { reason: string | null; expiresAt: number }>>();
  const sessionDnsInflight = new WeakMap<Session, Map<string, Promise<string | null>>>();
  const windowActiveTab = new WeakMap<BrowserWindow, string>();
  const windowViewportSeq = new WeakMap<BrowserWindow, number>();
  const trackedWindows = new WeakSet<BrowserWindow>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const sessionDefaultTab = new Map<string, string>();
  const freeEphemeralSlots: number[] = Array.from({ length: MAX_TABS }, (_v, i) => i);
  let activeTabId: string | null = null;
  let disposed = false;
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;

  /** Serializes mutating/DOM operations on one tab so concurrent subagents never interleave refs or nav state (P1-8). */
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

  function trackedSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (disposed) return Promise.resolve();
    if (signal?.aborted) {
      return Promise.reject(new BrowserManagerError("platform.browser_timeout", "Browser operation was cancelled"));
    }
    return new Promise<void>((resolveSleep, rejectSleep) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        activeTimers.delete(timer);
        rejectSleep(new BrowserManagerError("platform.browser_timeout", "Browser operation was cancelled"));
      };
      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        signal?.removeEventListener("abort", onAbort);
        resolveSleep();
      }, ms);
      activeTimers.add(timer);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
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
        onAbort = () => {
          reject(new BrowserManagerError("platform.browser_timeout", "Browser operation was cancelled"));
        };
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

  function summaryOf(tab: TabEntry): BrowserTabRecordSummary {
    let errorCount = tab.networkErrors.length + tab.pageErrors.length;
    let warningCount = 0;
    for (const entry of tab.consoleLogs) {
      if (entry.level === "error") errorCount += 1;
      else if (entry.level === "warning") warningCount += 1;
    }
    return {
      id: tab.id,
      url: sanitizeDisplayUrl(tab.url, 2048),
      title: tab.title,
      loading: tab.loading,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      ephemeral: tab.ephemeral,
      lastError: tab.lastError,
      errorCount,
      warningCount,
      createdAt: tab.createdAt,
    };
  }

  function statePayload(): {
    readonly tabs: readonly BrowserTabRecordSummary[];
    readonly activeTabId: string | null;
  } {
    return {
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
    pushRing(
      tab.pageErrors,
      {
        ts: Date.now(),
        kind: "blocked",
        url: sanitizeDisplayUrl(rawUrl, 500),
        message: reason,
      },
      MAX_PAGE_ERRORS,
    );
    emitTabsChanged();
  }

  /** Resolves non-IP hostnames via Electron's own network service (with TTL cache, timeout & dedup) to defeat cloud metadata DNS/rebinding bypasses. */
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
        // Under purely DIRECT connectivity, fail closed on DNS resolution errors instead of fail-open.
        // Multi-entry proxy fallback lists like "DIRECT; PROXY 127.0.0.1:7890" are NOT pure direct.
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

  function ensureSessionGuards(targetSession: Session): void {
    isolatedSessions.add(targetSession);
    if (guardedSessions.has(targetSession)) return;
    guardedSessions.add(targetSession);

    // Deny ALL OS permissions (including clipboard write, camera, mic, geo, notifications, USB/HID/serial/MIDI).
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

    // Block unsolicited file downloads from untrusted pages inside the isolated preview.
    targetSession.on("will-download", (event, item) => {
      event.preventDefault();
      item.cancel();
    });

    targetSession.webRequest.onBeforeRequest((details, callback) => {
      const safeCallback = (resp: Electron.CallbackResponse): void => {
        try {
          callback(resp);
        } catch {
          // Ignore callback invocation after tab close or session teardown.
        }
      };
      // Allow Chromium internal error pages and detached DevTools inspector assets so failed loads don't loop into ERR_FAILED (-2).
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
            () => {
              // Fail closed if DNS check promise rejects unexpectedly (P1-4).
              safeCallback({ cancel: true });
            },
          );
          return;
        }
      }
      safeCallback({});
    });

    // Defense-in-depth: record any redirect whose connected IP turned out to be metadata.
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
      pushRing(
        owner.networkErrors,
        {
          ts: Date.now(),
          method: details.method,
          url: sanitizeDisplayUrl(details.url, 500),
          resourceType: details.resourceType,
          statusCode: details.statusCode,
          error: `HTTP ${details.statusCode}`,
        },
        MAX_NETWORK_ERRORS,
      );
      emitTabsChanged();
    });

    targetSession.webRequest.onErrorOccurred((details) => {
      if (details.error === "net::ERR_ABORTED" || details.webContentsId === undefined) return;
      const owner = tabByWebContentsId.get(details.webContentsId);
      if (owner === undefined) return;
      pushRing(
        owner.networkErrors,
        {
          ts: Date.now(),
          method: details.method,
          url: sanitizeDisplayUrl(details.url, 500),
          resourceType: details.resourceType,
          statusCode: null,
          error: details.error,
        },
        MAX_NETWORK_ERRORS,
      );
      emitTabsChanged();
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
    // P1-10: Detach native WebContentsView immediately on renderer reload (Ctrl+R) or crash so it never floats over #boot.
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

  async function captureTabImage(
    tab: TabEntry,
    opts: {
      readonly timeoutMs: number;
      readonly format?: "png" | "jpeg";
      readonly quality?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ readonly snapshot: CachedSnapshot; readonly cached: boolean }> {
    const format = opts.format ?? "png";
    const quality = Math.max(20, Math.min(100, Math.round(opts.quality ?? 85)));
    const startUrl = tab.url;
    const canTryLive =
      !tab.disposed &&
      !tab.view.webContents.isDestroyed() &&
      !tab.view.webContents.isCrashed() &&
      tab.attachedWindow !== null &&
      tab.viewVisible &&
      !tab.attachedWindow.isDestroyed() &&
      tab.attachedWindow.isVisible() &&
      !tab.attachedWindow.isMinimized();

    if (canTryLive) {
      try {
        const img = await withTimeout(
          tab.view.webContents.capturePage(),
          opts.timeoutMs,
          "Browser screenshot timed out",
          opts.signal,
        );
        if (!tab.disposed && !tab.view.webContents.isDestroyed() && tab.url === startUrl) {
          const size = img.getSize();
          if (size.width > 0 && size.height > 0) {
            const buf = format === "jpeg" ? img.toJPEG(quality) : img.toPNG();
            const snapshot: CachedSnapshot = {
              url: startUrl,
              dataBase64: buf.toString("base64"),
              mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
              width: size.width,
              height: size.height,
              capturedAt: Date.now(),
            };
            tab.cachedSnapshot = snapshot;
            return { snapshot, cached: false };
          }
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        log.warn("browser", "capturePage failed, falling back to cached snapshot", {
          tabId: tab.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (tab.cachedSnapshot !== null && tab.cachedSnapshot.url === tab.url) {
      const wantedMime: CachedSnapshot["mimeType"] = format === "jpeg" ? "image/jpeg" : "image/png";
      if (tab.cachedSnapshot.mimeType === wantedMime) {
        return { snapshot: tab.cachedSnapshot, cached: true };
      }
      try {
        const decoded = nativeImage.createFromBuffer(Buffer.from(tab.cachedSnapshot.dataBase64, "base64"));
        const converted = format === "jpeg" ? decoded.toJPEG(quality) : decoded.toPNG();
        return {
          snapshot: {
            ...tab.cachedSnapshot,
            dataBase64: converted.toString("base64"),
            mimeType: wantedMime,
          },
          cached: true,
        };
      } catch {
        return { snapshot: tab.cachedSnapshot, cached: true };
      }
    }
    throw new BrowserManagerError(
      "platform.browser_failed",
      "Browser viewport display surface is unavailable for screenshot (open the built-in browser panel in a visible window first).",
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

    // Strictly isolated: NO preload, sandboxed renderer, contextIsolation, dialogs disabled, zero Node/Electron access.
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
        disableDialogs: true,
        disableHtmlFullscreenWindowResize: true,
        focusOnNavigation: false,
      },
    });
    view.setBackgroundColor("#ffffff");
    // Give newly created views a non-zero initial viewport before the panel attaches them so headless/first-paint layout never collapses to 0x0.
    view.setBounds({ ...DEFAULT_VIEW_BOUNDS });

    const wc = view.webContents;
    const tab: TabEntry = {
      id,
      view,
      webContentsId: wc.id,
      partition,
      ephemeralSlot,
      targetSession,
      ephemeral,
      createdAt: Date.now(),
      url: "about:blank",
      title: "",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      lastError: null,
      pendingBlockReason: null,
      pendingBlockNavSeq: 0,
      navSeq: 0,
      opQueue: Promise.resolve(),
      popupTimestamps: [],
      consoleLogs: [],
      networkErrors: [],
      pageErrors: [],
      cachedSnapshot: null,
      attachedWindow: null,
      viewVisible: false,
      axQueue: Promise.resolve(),
      disposed: false,
    };
    tabs.set(id, tab);
    tabByWebContentsId.set(wc.id, tab);
    if (opts.activate !== false || activeTabId === null) {
      activeTabId = id;
    }

    // Strict navigation, subframe, redirect, auth, cert, popup, and webview containment.
    wc.on("will-attach-webview", (event) => event.preventDefault());
    wc.on("did-attach-webview", (_event, guest) => {
      try {
        guest.close();
      } catch {
        // Ignore already-destroyed guest webContents.
      }
    });
    // Suppress OS HTTP auth / NTLM / client certificate / Bluetooth prompts and settle callbacks so 401/mTLS never hangs.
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

    // Rate-limited popup handler: denies new Electron windows, rejects `about:blank`, never hijacks `activeTabId`.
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
        // Open in background without stealing `activeTabId` or auto-revealing so active Agent targeting is safe.
        const popupTab = createTabSync({ ephemeral: tab.ephemeral, activate: false });
        void navigateTab(popupTab, check.url, { waitUntil: "commit", timeoutMs: 15_000, reveal: false }).catch(
          () => {},
        );
      } catch {
        // Tab limit or teardown.
      }
      return { action: "deny" };
    });

    // Electron 45 `console-message` passes a single details object with string `level`.
    wc.on("console-message", (details) => {
      pushRing(
        tab.consoleLogs,
        {
          ts: Date.now(),
          level: normalizeConsoleLevel(details.level),
          message: String(details.message ?? "").slice(0, 2000),
          source: sanitizeDisplayUrl(String(details.sourceId ?? ""), 300),
          line: typeof details.lineNumber === "number" ? details.lineNumber : 0,
        },
        MAX_CONSOLE_LOGS,
      );
      if (details.level === "error" || details.level === "warning") {
        emitTabsChanged();
      }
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
      if (tab.url !== url) tab.cachedSnapshot = null;
      tab.url = url;
      tab.lastError = null;
      syncNavFlags(tab);
      emitTabsChanged();
    });
    wc.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      tab.url = url;
      tab.cachedSnapshot = null;
      syncNavFlags(tab);
      emitTabsChanged();
    });
    wc.on("page-title-updated", (_event, title) => {
      tab.title = title;
      emitTabsChanged();
    });
    wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      const message = `${errorDescription} (${errorCode})`;
      tab.loading = false;
      tab.lastError = message;
      pushRing(
        tab.pageErrors,
        { ts: Date.now(), kind: "load", url: sanitizeDisplayUrl(validatedURL, 500), message },
        MAX_PAGE_ERRORS,
      );
      emitTabsChanged();
    });
    wc.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit") return;
      const aclHint =
        process.platform === "win32" &&
        details.exitCode === WIN_STATUS_BREAKPOINT_EXIT_CODE &&
        options.installMode !== undefined &&
        options.installMode !== "nsis"
          ? " — on Windows portable/zip builds, verify ALL RESTRICTED APPLICATION PACKAGES (*S-1-15-2-2) has Read&Execute ACL on the app folder or use the NSIS installer"
          : "";
      const message = `Renderer process gone: ${details.reason} (${details.exitCode})${aclHint}`;
      tab.loading = false;
      tab.lastError = message;
      tab.cachedSnapshot = null;
      pushRing(
        tab.pageErrors,
        { ts: Date.now(), kind: "crash", url: sanitizeDisplayUrl(tab.url, 500), message },
        MAX_PAGE_ERRORS,
      );
      log.warn("browser", "isolated browser tab process gone", {
        tabId: id,
        reason: details.reason,
        exitCode: details.exitCode,
        url: sanitizeDisplayUrl(tab.url, 500),
      });
      emitTabsChanged(true);
    });
    // P1-9: Clean up tab metadata and recycle ephemeral partition slot if WebContents is destroyed externally.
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
          // P2-4: Reject ERR_ABORTED promptly instead of hanging for the full 15–30s navigation timeout.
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
        // P2-4: Never silently succeed on navigation timeout.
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
    // Allow navigating a crashed tab so Chromium can spawn a fresh renderer process on recovery.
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
    // Do NOT await `loadURL` completion directly — Electron resolves `loadURL` only at `did-finish-load` without timeout.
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
    // Update `activeTabId` synchronously BEFORE any await so concurrent calls never hit a dangling tab ID.
    if (activeTabId === tabId) {
      const remaining = [...tabs.keys()];
      activeTabId = remaining.length > 0 ? (remaining[remaining.length - 1] ?? null) : null;
    }

    const wc = tab.view.webContents;
    if (!wc.isDestroyed()) {
      if (wc.debugger.isAttached()) {
        try {
          wc.debugger.detach();
        } catch {
          // Ignore already-detached debugger.
        }
      }
      if (wc.isDevToolsOpened()) {
        try {
          wc.closeDevTools();
        } catch {
          // Ignore DevTools close race.
        }
      }
      // Await actual `destroyed` event before wiping & recycling ephemeral slot so `pagehide`/IndexedDB
      // flushes cannot leak state into the next incognito tab. If close stalls >1.5s, forcefully crash the renderer
      // and defer slot recycling until `destroyed` genuinely fires.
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

  async function getAxTreeText(
    tab: TabEntry,
    maxNodes: number,
    signal?: AbortSignal,
  ): Promise<{ readonly text: string; readonly count: number; readonly truncated: boolean } | null> {
    const run = async (): Promise<{
      readonly text: string;
      readonly count: number;
      readonly truncated: boolean;
    } | null> => {
      if (tab.disposed || signal?.aborted) return null;
      const wc = tab.view.webContents;
      if (wc.isDestroyed() || wc.isCrashed()) return null;
      let attachedByUs = false;
      try {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach("1.3");
          attachedByUs = true;
        }
        const result = (await withTimeout(
          wc.debugger.sendCommand("Accessibility.getFullAXTree", { depth: 8 }),
          5_000,
          "Accessibility tree snapshot timed out",
          signal,
        )) as { readonly nodes?: readonly RawAxNode[] };
        return formatCompactAxTree(result.nodes ?? [], { maxNodes, maxDepth: 8 });
      } catch (error) {
        log.warn("browser", "failed to collect AX tree", { tabId: tab.id, error });
        return null;
      } finally {
        if (attachedByUs && !wc.isDestroyed() && wc.debugger.isAttached()) {
          try {
            wc.debugger.detach();
          } catch {
            // Ignore detach race.
          }
        }
      }
    };
    const next = tab.axQueue.then(run, run);
    tab.axQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function runInIsolatedWorld<T>(
    tab: TabEntry,
    code: string,
    timeoutMs = 8_000,
    signal?: AbortSignal,
  ): Promise<T> {
    assertAlive(tab, signal);
    const out = (await withTimeout(
      tab.view.webContents.executeJavaScriptInIsolatedWorld(ISOLATED_REF_WORLD_ID, [{ code }], true),
      timeoutMs,
      "Browser page script timed out",
      signal,
    )) as T;
    assertAlive(tab, signal);
    return out;
  }

  async function locateTargetPoint(
    tab: TabEntry,
    target: { readonly ref?: string; readonly selector?: string; readonly x?: number; readonly y?: number },
    signal?: AbortSignal,
  ): Promise<{ readonly x: number; readonly y: number; readonly tag?: string; readonly name?: string }> {
    if (target.x !== undefined && target.y !== undefined && target.ref === undefined && target.selector === undefined) {
      return { x: Math.round(target.x), y: Math.round(target.y) };
    }
    const payload = JSON.stringify({ ref: target.ref ?? null, selector: target.selector ?? null });
    const found = await runInIsolatedWorld<
      | { readonly ok: true; readonly x: number; readonly y: number; readonly tag: string; readonly name: string }
      | { readonly ok: false; readonly reason: string }
    >(
      tab,
      `(() => {
        ${SENSITIVE_FIELD_HELPER_JS}
        const p = ${payload};
        let el = null;
        if (p.ref) {
          const r = derefEl(p.ref);
          if (!r.ok) return r;
          el = r.el;
        } else if (p.selector) {
          const q = safeQuery(document, p.selector);
          if (!q.ok) return q;
          el = q.el;
          if (!el) return { ok: false, reason: 'No element matched selector: ' + p.selector };
        } else {
          return { ok: false, reason: 'Must provide ref, selector, or x/y coordinates.' };
        }
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) {
          return { ok: false, reason: 'Target element is not visible (zero size).' };
        }
        const sensitive = isSensitiveEl(el);
        const label = sensitive
          ? (el.getAttribute('aria-label') || '[redacted]').slice(0, 80)
          : (el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
        return {
          ok: true,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          tag: el.tagName.toLowerCase(),
          name: label
        };
      })()`,
      8_000,
      signal,
    );
    if (!found.ok) {
      throw new BrowserManagerError("platform.browser_failed", found.reason);
    }
    return { x: found.x, y: found.y, tag: found.tag, name: found.name };
  }

  async function handleAct(tab: TabEntry, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    assertAlive(tab, signal);
    const kind = parseOptionalString(params, "kind") ?? "";
    const isReadOnlyAct = kind === "wait" || kind === "scroll" || kind === "hover";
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
          liveOrigin = parsedLive.protocol === "http:" || parsedLive.protocol === "https:" ? parsedLive.origin : null;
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
          liveHost === "localhost" || liveHost.endsWith(".localhost") || liveHost === "127.0.0.1" || liveHost === "::1";
        if (!isLocal) {
          throw new BrowserManagerError(
            "platform.browser_blocked",
            `Refusing unconfirmed mutation (${kind}) on persistent non-local origin "${liveOrigin}".`,
          );
        }
      }
    }
    const ref = parseOptionalString(params, "ref");
    const selector = parseOptionalString(params, "selector");
    const x = parseOptionalNumber(params, "x");
    const y = parseOptionalNumber(params, "y");
    const value = parseOptionalString(params, "value");
    const key = parseOptionalString(params, "key");
    const deltaX = parseOptionalNumber(params, "deltaX") ?? 0;
    const deltaY = parseOptionalNumber(params, "deltaY") ?? 480;
    const waitMs = parseOptionalNumber(params, "waitMs");
    const waitForSelector = parseOptionalString(params, "waitForSelector");
    const timeoutMs = Math.max(500, Math.min(20_000, Math.round(parseOptionalNumber(params, "timeoutMs") ?? 10_000)));

    switch (kind) {
      case "click":
      case "dblclick":
      case "hover": {
        const point = await locateTargetPoint(
          tab,
          {
            ...(ref !== undefined ? { ref } : {}),
            ...(selector !== undefined ? { selector } : {}),
            ...(x !== undefined ? { x } : {}),
            ...(y !== undefined ? { y } : {}),
          },
          signal,
        );
        assertAlive(tab, signal);
        wc.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
        if (kind === "click" || kind === "dblclick") {
          const clickCount = kind === "dblclick" ? 2 : 1;
          wc.sendInputEvent({ type: "mouseDown", x: point.x, y: point.y, button: "left", clickCount });
          wc.sendInputEvent({ type: "mouseUp", x: point.x, y: point.y, button: "left", clickCount });
          tab.cachedSnapshot = null;
        }
        await trackedSleep(80, signal);
        assertAlive(tab, signal);
        return {
          ok: true,
          kind,
          x: point.x,
          y: point.y,
          ...(point.tag !== undefined ? { tag: point.tag } : {}),
          ...(point.name !== undefined && point.name !== "" ? { name: point.name } : {}),
          url: sanitizeDisplayUrl(wc.getURL(), 2048),
          title: wc.getTitle(),
        };
      }
      case "fill": {
        if (value === undefined) {
          throw new BrowserManagerError("platform.browser_failed", "fill requires a string value");
        }
        const payload = JSON.stringify({ ref: ref ?? null, selector: selector ?? null, value });
        const result = await runInIsolatedWorld<
          | { readonly ok: true; readonly tag: string; readonly redacted: boolean }
          | { readonly ok: false; readonly reason: string }
        >(
          tab,
          `(() => {
            ${SENSITIVE_FIELD_HELPER_JS}
            const p = ${payload};
            let el = null;
            if (p.ref) {
              const r = derefEl(p.ref);
              if (!r.ok) return r;
              el = r.el;
            } else if (p.selector) {
              const q = safeQuery(document, p.selector);
              if (!q.ok) return q;
              el = q.el;
              if (!el) return { ok: false, reason: 'No element matched selector: ' + p.selector };
            } else {
              el = document.activeElement;
            }
            if (!el) return { ok: false, reason: 'No target element to fill.' };
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            el.focus();
            const tag = el.tagName.toLowerCase();
            const sensitive = isSensitiveEl(el);
            if (tag === 'input') {
              const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
              if (desc && desc.set) desc.set.call(el, p.value);
              else el.value = p.value;
            } else if (tag === 'textarea') {
              const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
              if (desc && desc.set) desc.set.call(el, p.value);
              else el.value = p.value;
            } else if (el.isContentEditable) {
              el.textContent = p.value;
            } else {
              return { ok: false, reason: 'Target <' + tag + '> is not editable.' };
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, tag, redacted: sensitive };
          })()`,
          8_000,
          signal,
        );
        if (!result.ok) throw new BrowserManagerError("platform.browser_failed", result.reason);
        tab.cachedSnapshot = null;
        return { ok: true, kind, tag: result.tag, redacted: result.redacted };
      }
      case "type": {
        if (value === undefined) {
          throw new BrowserManagerError("platform.browser_failed", "type requires a string value");
        }
        if (ref !== undefined || selector !== undefined || (x !== undefined && y !== undefined)) {
          const point = await locateTargetPoint(
            tab,
            {
              ...(ref !== undefined ? { ref } : {}),
              ...(selector !== undefined ? { selector } : {}),
              ...(x !== undefined ? { x } : {}),
              ...(y !== undefined ? { y } : {}),
            },
            signal,
          );
          assertAlive(tab, signal);
          wc.sendInputEvent({ type: "mouseDown", x: point.x, y: point.y, button: "left", clickCount: 1 });
          wc.sendInputEvent({ type: "mouseUp", x: point.x, y: point.y, button: "left", clickCount: 1 });
        }
        assertAlive(tab, signal);
        await withTimeout(wc.insertText(value), timeoutMs, "Browser insertText timed out", signal);
        tab.cachedSnapshot = null;
        return { ok: true, kind, length: value.length };
      }
      case "press": {
        const combo = parseKeyCombo(key ?? value ?? "Enter");
        assertAlive(tab, signal);
        wc.sendInputEvent({ type: "keyDown", keyCode: combo.keyCode, modifiers: combo.modifiers });
        if (combo.keyCode.length === 1 && combo.modifiers.length === 0) {
          wc.sendInputEvent({ type: "char", keyCode: combo.keyCode });
        }
        wc.sendInputEvent({ type: "keyUp", keyCode: combo.keyCode, modifiers: combo.modifiers });
        tab.cachedSnapshot = null;
        await trackedSleep(60, signal);
        assertAlive(tab, signal);
        return { ok: true, kind, key: key ?? value ?? "Enter", url: sanitizeDisplayUrl(wc.getURL(), 2048) };
      }
      case "select": {
        if (value === undefined) {
          throw new BrowserManagerError("platform.browser_failed", "select requires a string value");
        }
        const payload = JSON.stringify({ ref: ref ?? null, selector: selector ?? null, value });
        const result = await runInIsolatedWorld<
          { readonly ok: true; readonly selected: string } | { readonly ok: false; readonly reason: string }
        >(
          tab,
          `(() => {
            ${SENSITIVE_FIELD_HELPER_JS}
            const p = ${payload};
            let el = null;
            if (p.ref) {
              const r = derefEl(p.ref);
              if (!r.ok) return r;
              el = r.el;
            } else if (p.selector) {
              const q = safeQuery(document, p.selector);
              if (!q.ok) return q;
              el = q.el;
            }
            if (!el || !el.isConnected || el.tagName.toLowerCase() !== 'select') {
              return { ok: false, reason: 'Target is not a connected <select> element.' };
            }
            const opts = Array.from(el.options);
            const match = opts.find((o) => o.value === p.value) || opts.find((o) => o.text.trim() === p.value);
            if (!match) return { ok: false, reason: 'Option not found: ' + p.value };
            el.value = match.value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, selected: match.value };
          })()`,
          8_000,
          signal,
        );
        if (!result.ok) throw new BrowserManagerError("platform.browser_failed", result.reason);
        tab.cachedSnapshot = null;
        return { ok: true, kind, selected: result.selected };
      }
      case "scroll": {
        const payload = JSON.stringify({ ref: ref ?? null, selector: selector ?? null, deltaX, deltaY });
        const result = await runInIsolatedWorld<
          | { readonly ok: true; readonly scrollX: number; readonly scrollY: number }
          | { readonly ok: false; readonly reason: string }
        >(
          tab,
          `(() => {
            ${SENSITIVE_FIELD_HELPER_JS}
            const p = ${payload};
            let el = null;
            if (p.ref) {
              const r = derefEl(p.ref);
              if (!r.ok) return r;
              el = r.el;
            } else if (p.selector) {
              const q = safeQuery(document, p.selector);
              if (!q.ok) return q;
              el = q.el;
            }
            if (el && el.isConnected) {
              el.scrollBy({ left: p.deltaX, top: p.deltaY, behavior: 'instant' });
              return { ok: true, scrollX: Math.round(el.scrollLeft), scrollY: Math.round(el.scrollTop) };
            }
            window.scrollBy({ left: p.deltaX, top: p.deltaY, behavior: 'instant' });
            return { ok: true, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) };
          })()`,
          8_000,
          signal,
        );
        if (!result.ok) throw new BrowserManagerError("platform.browser_failed", result.reason);
        tab.cachedSnapshot = null;
        return { ok: true, kind, scrollX: result.scrollX, scrollY: result.scrollY };
      }
      case "wait": {
        if (waitForSelector !== undefined && waitForSelector !== "") {
          const deadline = Date.now() + timeoutMs;
          const escaped = JSON.stringify(waitForSelector);
          while (Date.now() < deadline) {
            assertAlive(tab, signal);
            const probe = await runInIsolatedWorld<{ readonly matched: boolean; readonly error?: string }>(
              tab,
              `(() => { try { return { matched: Boolean(document.querySelector(${escaped})) }; } catch (e) { return { matched: false, error: 'Invalid CSS selector: ' + String(e) }; } })()`,
              3_000,
              signal,
            );
            if (probe.error !== undefined) {
              throw new BrowserManagerError("platform.browser_failed", probe.error);
            }
            if (probe.matched) return { ok: true, kind, matched: true, selector: waitForSelector };
            await trackedSleep(150, signal);
          }
          throw new BrowserManagerError(
            "platform.browser_timeout",
            `Timed out waiting for selector "${waitForSelector}" after ${timeoutMs}ms`,
          );
        }
        const delay = Math.max(50, Math.min(10_000, Math.round(waitMs ?? 1_000)));
        await trackedSleep(delay, signal);
        return { ok: true, kind, waitedMs: delay };
      }
      default:
        throw new BrowserManagerError("platform.browser_failed", `Unsupported browser action: ${kind}`);
    }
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
    const formatValueInHost = (
      val: unknown,
      fallbackType: string,
      description?: string,
    ): { readonly json: string; readonly kind: string; readonly truncated: boolean } => {
      if (fallbackType === "undefined") {
        return { json: "undefined", kind: "undefined", truncated: false };
      }
      let raw: string;
      if (val === undefined && description !== undefined) {
        raw = description;
      } else {
        try {
          const s = JSON.stringify(val, null, 2);
          raw = typeof s === "string" ? s : String(val);
        } catch {
          raw = description ?? String(val);
        }
      }
      if (raw.length > MAX_EVAL_RESULT_CHARS) {
        return { json: raw.slice(0, MAX_EVAL_RESULT_CHARS), kind: fallbackType, truncated: true };
      }
      return { json: raw, kind: fallbackType, truncated: false };
    };

    const runCdpEval = async (): Promise<unknown> => {
      assertAlive(tab, signal);
      const wc = tab.view.webContents;
      let attachedByUs = false;
      let useCdp = false;
      try {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach("1.3");
          attachedByUs = true;
        }
        useCdp = true;
      } catch {
        useCdp = false;
      }

      const terminateStuckV8 = async (): Promise<void> => {
        if (wc.isDestroyed()) return;
        if (useCdp && wc.debugger.isAttached()) {
          try {
            await withTimeout(
              wc.debugger.sendCommand("Runtime.terminateExecution"),
              500,
              "Runtime.terminateExecution timed out",
            );
            return;
          } catch {
            // Fall through to renderer crash recovery below.
          }
        }
        try {
          wc.forcefullyCrashRenderer();
        } catch {
          // Ignore teardown race.
        }
      };

      try {
        if (useCdp) {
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
            evalResp = (await withTimeout(
              wc.debugger.sendCommand("Runtime.evaluate", {
                expression: cdpExpr,
                awaitPromise: true,
                returnByValue: true,
                userGesture: false,
                timeout: timeoutMs,
              }),
              timeoutMs + 500,
              "Browser evaluation timed out",
              signal,
            )) as CdpEvalResponse;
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
            // Retry without `returnByValue` when an expression returns a circular object / DOM element.
            if (/circular|object reference chain is too long/iu.test(msg)) {
              evalResp = (await withTimeout(
                wc.debugger.sendCommand("Runtime.evaluate", {
                  expression: cdpExpr,
                  awaitPromise: true,
                  returnByValue: false,
                  userGesture: false,
                  timeout: timeoutMs,
                }),
                timeoutMs + 500,
                "Browser evaluation timed out",
                signal,
              )) as CdpEvalResponse;
            } else {
              throw err;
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
          const formatted =
            r?.unserializableValue !== undefined
              ? { json: r.unserializableValue, kind: r.type ?? "unknown", truncated: false }
              : formatValueInHost(r?.value, r?.type ?? "unknown", r?.description);
          return {
            tabId: tab.id,
            url: sanitizeDisplayUrl(wc.getURL(), 2048),
            kind: formatted.kind,
            result: formatted.json,
            truncated: formatted.truncated,
          };
        }

        // Fallback when debugger attachment is unavailable (e.g. external debugger attached): `userGesture: false` + prototype-safe null-proto wrapper.
        const fallbackWrapped = `(async () => {
          const __stringify = JSON.stringify;
          const __limit = ${MAX_EVAL_RESULT_CHARS};
          const args = ${serializedArgs};
          const __res = await (async () => ${body})();
          const __out = Object.create(null);
          __out.kind = typeof __res;
          if (__res === undefined) { __out.json = "undefined"; __out.truncated = false; return __out; }
          let __raw;
          try {
            const __s = __stringify(__res, null, 2);
            __raw = typeof __s === "string" ? __s : String(__res);
          } catch {
            __raw = String(__res);
          }
          __out.truncated = __raw.length > __limit;
          __out.json = __out.truncated ? __raw.slice(0, __limit) : __raw;
          return __out;
        })()`;
        const outcome = (await withTimeout(
          wc.executeJavaScript(fallbackWrapped, false),
          timeoutMs,
          "Browser evaluation timed out",
          signal,
        ).catch(async (err: unknown) => {
          if (err instanceof BrowserManagerError && err.code === "platform.browser_timeout") {
            await terminateStuckV8();
          }
          throw err;
        })) as { readonly json?: string; readonly kind?: string; readonly truncated?: boolean };
        assertAlive(tab, signal);
        tab.cachedSnapshot = null;
        const raw = typeof outcome?.json === "string" ? outcome.json : "null";
        const truncated = outcome?.truncated === true || raw.length > MAX_EVAL_RESULT_CHARS;
        return {
          tabId: tab.id,
          url: sanitizeDisplayUrl(wc.getURL(), 2048),
          kind: outcome?.kind ?? "unknown",
          result: truncated ? raw.slice(0, MAX_EVAL_RESULT_CHARS) : raw,
          truncated,
        };
      } catch (error) {
        if (error instanceof BrowserManagerError) throw error;
        const msg = error instanceof Error ? error.message : String(error);
        throw new BrowserManagerError("platform.browser_failed", `Evaluation failed: ${msg}`);
      } finally {
        if (attachedByUs && !wc.isDestroyed() && wc.debugger.isAttached()) {
          try {
            wc.debugger.detach();
          } catch {
            // Ignore detach race.
          }
        }
      }
    };

    const next = tab.axQueue.then(runCdpEval, runCdpEval);
    tab.axQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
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

      // Clip negative origins without sliding the native view over the sidebar/title bar overlay.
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
        let snapshotDataUrl: string | undefined;
        let snapshotTabId: string | undefined;
        // Only capture the explicitly requested tab (or the window's active tab when `request.tabId === null`).
        const snapTarget = request.tabId !== null ? targetTab : previousTab;
        if (
          request.captureSnapshot === true &&
          snapTarget !== undefined &&
          !snapTarget.disposed &&
          snapTarget.attachedWindow === ownerWindow
        ) {
          try {
            const captured = await captureTabImage(snapTarget, {
              timeoutMs: OCCLUSION_CAPTURE_TIMEOUT_MS,
              format: "png",
            });
            snapshotDataUrl = `data:${captured.snapshot.mimeType};base64,${captured.snapshot.dataBase64}`;
            snapshotTabId = snapTarget.id;
          } catch {
            // No cached surface yet (e.g. about:blank or before first paint).
          }
        }
        // Abort detach if a newer `setViewport` call superseded us while awaiting `capturePage()`.
        if (disposed || ownerWindow.isDestroyed() || windowViewportSeq.get(ownerWindow) !== seq) {
          return {};
        }
        const currentAttachedId = windowActiveTab.get(ownerWindow);
        const currentAttached = currentAttachedId !== undefined ? tabs.get(currentAttachedId) : undefined;
        if (currentAttached !== undefined) {
          // Prefer `view.setVisible(false)` over `removeChildView` on temporary occlusion/tray hides to eliminate
          // native HWND/compositor destroy-recreate churn on Toast/Dropdown/Modal overlays.
          if (request.tabId === currentAttached.id || request.captureSnapshot === true) {
            if (currentAttached.viewVisible) {
              try {
                currentAttached.view.setVisible(false);
              } catch {
                detachTabFromWindow(currentAttached);
              }
              currentAttached.viewVisible = false;
            }
          } else {
            detachTabFromWindow(currentAttached);
          }
        }
        return snapshotDataUrl !== undefined && snapshotTabId !== undefined ? { snapshotDataUrl, snapshotTabId } : {};
      }

      if (previousTab !== undefined && previousTab.id !== targetTab.id) {
        detachTabFromWindow(previousTab);
      }
      if (targetTab.attachedWindow !== null && targetTab.attachedWindow !== ownerWindow) {
        // P1-3: Multi-window arbitration — never allow an unfocused background window to steal the view
        // away from the currently focused window; return a cached snapshot so it stays rendered until focused.
        if (targetTab.attachedWindow.isFocused() && !ownerWindow.isFocused()) {
          const snap = targetTab.cachedSnapshot;
          if (snap !== null && snap.url === targetTab.url) {
            return {
              snapshotDataUrl: `data:${snap.mimeType};base64,${snap.dataBase64}`,
              snapshotTabId: targetTab.id,
            };
          }
          return {};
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
              // P2-4: Roll back empty orphan tab when initial navigation fails or is cancelled.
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
            if (t.targetSession === targetSession) t.cachedSnapshot = null;
          }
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
            const includeAxTree = parseOptionalBoolean(params, "includeAxTree") !== false;
            const includeText = parseOptionalBoolean(params, "includeText") !== false;
            const selector = parseOptionalString(params, "selector");
            const maxNodes = Math.max(10, Math.min(300, Math.round(parseOptionalNumber(params, "maxNodes") ?? 120)));
            const maxTextChars = Math.max(
              200,
              Math.min(32_000, Math.round(parseOptionalNumber(params, "maxTextChars") ?? 8_000)),
            );
            const domSnap = await runInIsolatedWorld<Record<string, unknown>>(
              tab,
              buildSnapshotScript({
                includeText,
                ...(selector !== undefined && selector !== "" ? { selector } : {}),
                maxRefs: MAX_SNAPSHOT_REFS,
                maxTextChars,
              }),
              8_000,
              signal,
            );
            if (typeof domSnap.error === "string") {
              throw new BrowserManagerError("platform.browser_failed", domSnap.error);
            }
            const ax = includeAxTree ? await getAxTreeText(tab, maxNodes, signal) : null;
            return {
              tabId: tab.id,
              ...domSnap,
              ...(ax !== null ? { axTree: ax.text, axNodeCount: ax.count, axTruncated: ax.truncated } : {}),
            };
          });
        }

        case "act": {
          const tab = resolveTab(parseOptionalString(params, "tabId"), parseOptionalString(params, "sessionId"));
          return runTabSerial(tab, () => handleAct(tab, params, signal));
        }

        case "eval": {
          const tab = resolveTab(parseOptionalString(params, "tabId"), parseOptionalString(params, "sessionId"));
          return runTabSerial(tab, () => handleEval(tab, params, signal));
        }

        case "diagnostics": {
          const tab = resolveTab(parseOptionalString(params, "tabId"), parseOptionalString(params, "sessionId"));
          const clear = parseOptionalBoolean(params, "clear") === true;
          const level = parseOptionalString(params, "level");
          const consoleLogs =
            level === "error" || level === "warning" || level === "info" || level === "debug"
              ? tab.consoleLogs.filter((entry) => entry.level === level)
              : [...tab.consoleLogs];
          const networkErrors = [...tab.networkErrors];
          const pageErrors = [...tab.pageErrors];
          let consoleErrors = 0;
          let consoleWarnings = 0;
          for (const entry of tab.consoleLogs) {
            if (entry.level === "error") consoleErrors += 1;
            else if (entry.level === "warning") consoleWarnings += 1;
          }
          if (clear) {
            tab.consoleLogs = [];
            tab.networkErrors = [];
            tab.pageErrors = [];
            tab.lastError = null;
            emitTabsChanged(true);
          }
          return {
            tabId: tab.id,
            url: sanitizeDisplayUrl(tab.url, 2048),
            consoleLogs,
            networkErrors,
            pageErrors,
            summary: {
              consoleErrors,
              consoleWarnings,
              networkErrors: networkErrors.length,
              pageErrors: pageErrors.length,
            },
          };
        }

        case "screenshot": {
          const tab = resolveTab(parseOptionalString(params, "tabId"), parseOptionalString(params, "sessionId"));
          const rawFmt = parseOptionalString(params, "format");
          const format = rawFmt === "jpeg" ? "jpeg" : "png";
          const quality = parseOptionalNumber(params, "quality");
          const { snapshot, cached } = await captureTabImage(tab, {
            timeoutMs: LIVE_CAPTURE_TIMEOUT_MS,
            format,
            ...(quality !== undefined ? { quality } : {}),
            ...(signal !== undefined ? { signal } : {}),
          });
          return {
            tabId: tab.id,
            url: sanitizeDisplayUrl(snapshot.url, 2048),
            title: tab.title,
            dataBase64: snapshot.dataBase64,
            mimeType: snapshot.mimeType,
            width: snapshot.width,
            height: snapshot.height,
            cached,
          };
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
        const wc = tab.view.webContents;
        if (!wc.isDestroyed()) {
          if (wc.debugger.isAttached()) {
            try {
              wc.debugger.detach();
            } catch {
              // Ignore teardown error.
            }
          }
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
