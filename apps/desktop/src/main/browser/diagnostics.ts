// Per-navigation CDP diagnostics collector (`Network`, `Runtime` console/exceptions, `Audits` issues).
// Buckets entries by main-frame new-document navigation (ring size 3), redacts sensitive headers/cookies/URLs,
// and fetches request/response bodies lazily with a 5s timeout and 10 KiB inline truncation.

import { isUtf8 } from "node:buffer";
import { type BrowserConsoleLevel, filterConsoleLogsByLevel, sanitizeDisplayUrl } from "../browser-url.ts";
import type { TabCdpSession } from "./cdp-session.ts";

export interface BrowserConsoleEntry {
  readonly id?: number;
  readonly ts: number;
  readonly level: BrowserConsoleLevel;
  readonly message: string;
  readonly source: string;
  readonly line: number;
  readonly count?: number;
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

export interface BrowserNetworkRequestEntry {
  readonly reqId: number;
  readonly cdpRequestId: string;
  readonly sessionId?: string;
  readonly ts: number;
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly isNavigationRequest: boolean;
  statusCode: number | null;
  statusText: string;
  mimeType: string;
  error: string | null;
  encodedDataLength: number;
  finished: boolean;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  hasPostData: boolean;
}

export interface BrowserAuditIssueEntry {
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

const MAX_NAVIGATIONS_SAVED = 3;
const MAX_REQUESTS_PER_NAV = 1_000;
const MAX_CONSOLE_PER_NAV = 10_000;
const MAX_AUDITS_PER_NAV = 200;
const MAX_NETWORK_ERRORS = 100;
const MAX_PAGE_ERRORS = 50;
const MAX_BODY_CHARS = 10_000;
const BODY_FETCH_TIMEOUT_MS = 5_000;

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-session-token",
  "api-key",
  "apikey",
]);

const SENSITIVE_QUERY_KEYS =
  /(?:^|_)(?:token|key|secret|password|passwd|pwd|auth|signature|sig|jwt|session|cookie|access_token|refresh_token|api_key)$/iu;

/** Redacts sensitive HTTP header values (cookies, auth tokens, API keys) case-insensitively. */
export function redactSensitiveHeaders(headers: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers === undefined || headers === null) return out;
  for (const [key, rawVal] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (SENSITIVE_HEADER_NAMES.has(lower) || lower.includes("token") || lower.includes("secret")) {
      out[key] = "<redacted>";
    } else {
      const val = typeof rawVal === "string" ? rawVal : String(rawVal ?? "");
      out[key] = val.slice(0, 512);
    }
  }
  return out;
}

/** Sanitizes URL userinfo and redacts secret-bearing query parameters before exposing to the model. */
export function redactDiagnosticUrl(rawUrl: string, maxLen = 500): string {
  const base = sanitizeDisplayUrl(rawUrl, maxLen * 2);
  try {
    const parsed = new URL(base);
    let mutated = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.test(key)) {
        parsed.searchParams.set(key, "REDACTED");
        mutated = true;
      }
    }
    return (mutated ? parsed.href : base).slice(0, maxLen);
  } catch {
    return base.slice(0, maxLen);
  }
}

function mapCdpConsoleType(raw: unknown): BrowserConsoleLevel {
  const t = typeof raw === "string" ? raw.toLowerCase() : "";
  if (t === "error" || t === "assert") return "error";
  if (t === "warning" || t === "warn") return "warning";
  if (t === "debug" || t === "trace" || t === "verbose") return "debug";
  return "info";
}

function formatCdpRemoteArg(arg: Record<string, unknown>): string {
  if (typeof arg.unserializableValue === "string") return arg.unserializableValue;
  if (arg.type === "string" && typeof arg.value === "string") return arg.value;
  if (arg.value !== undefined) {
    try {
      return typeof arg.value === "object" ? JSON.stringify(arg.value) : String(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  if (typeof arg.description === "string") return arg.description;
  return typeof arg.type === "string" ? `[${arg.type}]` : "";
}

interface NavBucket {
  readonly url: string;
  readonly startedAt: number;
  readonly requests: BrowserNetworkRequestEntry[];
  readonly consoleLogs: BrowserConsoleEntry[];
  readonly audits: BrowserAuditIssueEntry[];
  readonly auditKeys: Set<string>;
  readonly networkErrors: BrowserNetworkErrorEntry[];
  readonly pageErrors: BrowserPageErrorEntry[];
}

function makeBucket(url: string): NavBucket {
  return {
    url,
    startedAt: Date.now(),
    requests: [],
    consoleLogs: [],
    audits: [],
    auditKeys: new Set(),
    networkErrors: [],
    pageErrors: [],
  };
}

export class TabDiagnosticsCollector {
  private readonly cdp: TabCdpSession;
  private readonly onCountsChanged: () => void;
  private readonly unsubscribe: () => void;

  private buckets: NavBucket[] = [makeBucket("about:blank")];
  private readonly requestIndex = new Map<string, BrowserNetworkRequestEntry>();
  private readonly requestById = new Map<number, BrowserNetworkRequestEntry>();
  private lastSplitNavCdpReqId: string | null = null;
  private nextReqId = 1;
  private nextMsgId = 1;
  private nextIssueId = 1;

  constructor(cdp: TabCdpSession, onCountsChanged: () => void) {
    this.cdp = cdp;
    this.onCountsChanged = onCountsChanged;
    this.unsubscribe = cdp.onEvent((method, params, sessionId) => {
      this.handleEvent(method, params, sessionId);
    });
  }

  private get current(): NavBucket {
    const first = this.buckets[0];
    if (first !== undefined) return first;
    const fresh = makeBucket("about:blank");
    this.buckets = [fresh];
    return fresh;
  }

  /** Records a non-CDP Electron console message only when CDP debugger isn't attached (avoids duplicates). */
  recordFallbackConsole(entry: BrowserConsoleEntry): void {
    if (this.cdp.isAttached) return;
    this.pushConsole(entry);
  }

  recordPageError(entry: BrowserPageErrorEntry): void {
    const bucket = this.current;
    bucket.pageErrors.push(entry);
    if (bucket.pageErrors.length > MAX_PAGE_ERRORS) {
      bucket.pageErrors.splice(0, bucket.pageErrors.length - MAX_PAGE_ERRORS);
    }
    this.onCountsChanged();
  }

  recordFallbackNetworkError(entry: BrowserNetworkErrorEntry): void {
    if (this.cdp.isAttached) return;
    this.pushNetworkError(entry);
  }

  private pushNetworkError(entry: BrowserNetworkErrorEntry): void {
    const bucket = this.current;
    bucket.networkErrors.push(entry);
    if (bucket.networkErrors.length > MAX_NETWORK_ERRORS) {
      bucket.networkErrors.splice(0, bucket.networkErrors.length - MAX_NETWORK_ERRORS);
    }
    this.onCountsChanged();
  }

  private pushConsole(entry: BrowserConsoleEntry): void {
    const bucket = this.current;
    const prev = bucket.consoleLogs[bucket.consoleLogs.length - 1];
    if (
      prev !== undefined &&
      prev.level === entry.level &&
      prev.message === entry.message &&
      prev.source === entry.source &&
      prev.line === entry.line
    ) {
      bucket.consoleLogs[bucket.consoleLogs.length - 1] = {
        ...prev,
        ts: entry.ts,
        count: (prev.count ?? 1) + 1,
      };
      return;
    }
    const id = this.nextMsgId++;
    bucket.consoleLogs.push({ ...entry, id });
    if (bucket.consoleLogs.length > MAX_CONSOLE_PER_NAV) {
      bucket.consoleLogs.splice(0, bucket.consoleLogs.length - MAX_CONSOLE_PER_NAV);
    }
    if (entry.level === "error" || entry.level === "warning") {
      this.onCountsChanged();
    }
  }

  private rotateNavigation(url: string): void {
    const prev = this.current;
    const nextBucket = makeBucket(redactDiagnosticUrl(url, 2048));
    // Splice the main-frame navigation request (emitted before `Page.frameNavigated`) into the new bucket.
    let splitIdx = -1;
    for (let i = prev.requests.length - 1; i >= 0; i -= 1) {
      const req = prev.requests[i];
      if (req?.isNavigationRequest && req.cdpRequestId !== this.lastSplitNavCdpReqId) {
        splitIdx = i;
        this.lastSplitNavCdpReqId = req.cdpRequestId;
        break;
      }
    }
    if (splitIdx >= 0) {
      const moved = prev.requests.splice(splitIdx);
      nextBucket.requests.push(...moved);
    }
    this.buckets.unshift(nextBucket);
    if (this.buckets.length > MAX_NAVIGATIONS_SAVED) {
      const evicted = this.buckets.splice(MAX_NAVIGATIONS_SAVED);
      for (const b of evicted) {
        for (const r of b.requests) {
          const k = this.reqKey(r.cdpRequestId, r.sessionId);
          if (this.requestIndex.get(k) === r) {
            this.requestIndex.delete(k);
          }
          this.requestById.delete(r.reqId);
        }
      }
    }
    this.onCountsChanged();
  }

  private reqKey(cdpRequestId: string, sessionId?: string): string {
    return sessionId !== undefined ? `${sessionId}:${cdpRequestId}` : cdpRequestId;
  }

  private handleEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    if (method === "Page.frameNavigated") {
      const frame =
        typeof params.frame === "object" && params.frame !== null ? (params.frame as Record<string, unknown>) : null;
      if (sessionId === undefined && frame !== null && (frame.parentId === undefined || frame.parentId === "")) {
        const url = typeof frame.url === "string" ? frame.url : "about:blank";
        if (url !== "about:blank" || this.current.requests.length > 0 || this.current.consoleLogs.length > 0) {
          this.rotateNavigation(url);
        }
      }
      return;
    }

    if (method === "Network.requestWillBeSent") {
      const cdpReqId = typeof params.requestId === "string" ? params.requestId : "";
      const requestObj =
        typeof params.request === "object" && params.request !== null
          ? (params.request as Record<string, unknown>)
          : null;
      if (cdpReqId === "" || requestObj === null) return;
      const key = this.reqKey(cdpReqId, sessionId);
      const existing = this.requestIndex.get(key);
      // Finalize prior redirect hop if `redirectResponse` is present.
      const redirectResp =
        typeof params.redirectResponse === "object" && params.redirectResponse !== null
          ? (params.redirectResponse as Record<string, unknown>)
          : null;
      if (existing !== undefined && redirectResp !== null) {
        existing.statusCode = typeof redirectResp.status === "number" ? redirectResp.status : existing.statusCode;
        existing.statusText = typeof redirectResp.statusText === "string" ? redirectResp.statusText : "";
        existing.responseHeaders = {
          ...existing.responseHeaders,
          ...redactSensitiveHeaders(redirectResp.headers as Record<string, unknown> | undefined),
        };
        existing.finished = true;
      }

      const rawUrl = typeof requestObj.url === "string" ? requestObj.url : "";
      const resourceType = typeof params.type === "string" ? params.type : "Other";
      const isNav = resourceType === "Document" && sessionId === undefined && params.documentURL === rawUrl;
      const reqId = this.nextReqId++;
      const entry: BrowserNetworkRequestEntry = {
        reqId,
        cdpRequestId: cdpReqId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ts: Date.now(),
        method: typeof requestObj.method === "string" ? requestObj.method : "GET",
        url: redactDiagnosticUrl(rawUrl, 500),
        resourceType,
        isNavigationRequest: isNav,
        statusCode: null,
        statusText: "",
        mimeType: "",
        error: null,
        encodedDataLength: 0,
        finished: false,
        requestHeaders: redactSensitiveHeaders(requestObj.headers as Record<string, unknown> | undefined),
        responseHeaders: {},
        hasPostData: requestObj.hasPostData === true || typeof requestObj.postData === "string",
      };
      this.requestIndex.set(key, entry);
      this.requestById.set(reqId, entry);
      const bucket = this.current;
      bucket.requests.push(entry);
      if (bucket.requests.length > MAX_REQUESTS_PER_NAV) {
        const dropped = bucket.requests.shift();
        if (dropped !== undefined) {
          const dropKey = this.reqKey(dropped.cdpRequestId, dropped.sessionId);
          if (this.requestIndex.get(dropKey) === dropped) {
            this.requestIndex.delete(dropKey);
          }
          this.requestById.delete(dropped.reqId);
        }
      }
      return;
    }

    if (method === "Network.requestWillBeSentExtraInfo") {
      const cdpReqId = typeof params.requestId === "string" ? params.requestId : "";
      const entry = this.requestIndex.get(this.reqKey(cdpReqId, sessionId));
      if (entry !== undefined && typeof params.headers === "object" && params.headers !== null) {
        entry.requestHeaders = {
          ...entry.requestHeaders,
          ...redactSensitiveHeaders(params.headers as Record<string, unknown>),
        };
      }
      return;
    }

    if (method === "Network.responseReceived") {
      const cdpReqId = typeof params.requestId === "string" ? params.requestId : "";
      const responseObj =
        typeof params.response === "object" && params.response !== null
          ? (params.response as Record<string, unknown>)
          : null;
      const entry = this.requestIndex.get(this.reqKey(cdpReqId, sessionId));
      if (entry !== undefined && responseObj !== null) {
        entry.statusCode = typeof responseObj.status === "number" ? responseObj.status : null;
        entry.statusText = typeof responseObj.statusText === "string" ? responseObj.statusText : "";
        entry.mimeType = typeof responseObj.mimeType === "string" ? responseObj.mimeType : "";
        entry.responseHeaders = {
          ...entry.responseHeaders,
          ...redactSensitiveHeaders(responseObj.headers as Record<string, unknown> | undefined),
        };
        if (entry.statusCode !== null && entry.statusCode >= 400) {
          this.pushNetworkError({
            ts: Date.now(),
            method: entry.method,
            url: entry.url,
            resourceType: entry.resourceType,
            statusCode: entry.statusCode,
            error: `HTTP ${entry.statusCode}`,
          });
        }
      }
      return;
    }

    if (method === "Network.responseReceivedExtraInfo") {
      const cdpReqId = typeof params.requestId === "string" ? params.requestId : "";
      const entry = this.requestIndex.get(this.reqKey(cdpReqId, sessionId));
      if (entry !== undefined && typeof params.headers === "object" && params.headers !== null) {
        entry.responseHeaders = {
          ...entry.responseHeaders,
          ...redactSensitiveHeaders(params.headers as Record<string, unknown>),
        };
      }
      return;
    }

    if (method === "Network.loadingFinished") {
      const cdpReqId = typeof params.requestId === "string" ? params.requestId : "";
      const entry = this.requestIndex.get(this.reqKey(cdpReqId, sessionId));
      if (entry !== undefined) {
        entry.finished = true;
        if (typeof params.encodedDataLength === "number") entry.encodedDataLength = params.encodedDataLength;
      }
      return;
    }

    if (method === "Network.loadingFailed") {
      const cdpReqId = typeof params.requestId === "string" ? params.requestId : "";
      const errorText = typeof params.errorText === "string" ? params.errorText : "net::ERR_FAILED";
      const canceled = params.canceled === true || errorText === "net::ERR_ABORTED";
      const entry = this.requestIndex.get(this.reqKey(cdpReqId, sessionId));
      if (entry !== undefined) {
        entry.finished = true;
        entry.error = errorText;
        if (!canceled) {
          this.pushNetworkError({
            ts: Date.now(),
            method: entry.method,
            url: entry.url,
            resourceType: entry.resourceType,
            statusCode: entry.statusCode,
            error: errorText,
          });
        }
      }
      return;
    }

    if (method === "Runtime.consoleAPICalled") {
      const args = Array.isArray(params.args) ? (params.args as Record<string, unknown>[]) : [];
      const text = args.map(formatCdpRemoteArg).join(" ").slice(0, 2000);
      const stack =
        typeof params.stackTrace === "object" && params.stackTrace !== null
          ? (params.stackTrace as { readonly callFrames?: readonly Record<string, unknown>[] })
          : null;
      const topFrame = stack?.callFrames?.[0];
      const source = typeof topFrame?.url === "string" ? redactDiagnosticUrl(topFrame.url, 300) : "";
      const line = typeof topFrame?.lineNumber === "number" ? topFrame.lineNumber + 1 : 0;
      this.pushConsole({
        ts: Date.now(),
        level: mapCdpConsoleType(params.type),
        message: text,
        source,
        line,
      });
      return;
    }

    if (method === "Runtime.exceptionThrown") {
      const details =
        typeof params.exceptionDetails === "object" && params.exceptionDetails !== null
          ? (params.exceptionDetails as Record<string, unknown>)
          : null;
      if (details === null) return;
      const exc =
        typeof details.exception === "object" && details.exception !== null
          ? (details.exception as Record<string, unknown>)
          : null;
      const msg =
        (typeof exc?.description === "string" ? exc.description : undefined) ??
        (typeof details.text === "string" ? details.text : "Uncaught exception");
      const source = typeof details.url === "string" ? redactDiagnosticUrl(details.url, 300) : "";
      const line = typeof details.lineNumber === "number" ? details.lineNumber + 1 : 0;
      this.pushConsole({
        ts: Date.now(),
        level: "error",
        message: msg.slice(0, 2000),
        source,
        line,
      });
      return;
    }

    if (method === "Audits.issueAdded") {
      const issue =
        typeof params.issue === "object" && params.issue !== null ? (params.issue as Record<string, unknown>) : null;
      if (issue === null) return;
      const code = typeof issue.code === "string" ? issue.code : "UnknownIssue";
      const details =
        typeof issue.details === "object" && issue.details !== null ? (issue.details as Record<string, unknown>) : {};
      let summary = code;
      let matchedReqId: number | undefined;
      let backendNodeId: number | undefined;
      try {
        const serialized = JSON.stringify(details);
        summary = `${code}: ${serialized.slice(0, 240)}`;
        const reqMatch = /"requestId":"([^"]+)"/u.exec(serialized);
        if (reqMatch?.[1] !== undefined) {
          matchedReqId = this.requestIndex.get(this.reqKey(reqMatch[1], sessionId))?.reqId;
        }
        const nodeMatch = /"(?:violatingNodeId|nodeId|documentNodeId)":(\d+)/u.exec(serialized);
        if (nodeMatch?.[1] !== undefined) {
          backendNodeId = Number.parseInt(nodeMatch[1], 10);
        }
      } catch {
        // Ignore unserializable audit detail.
      }
      const bucket = this.current;
      const dedupKey = `${code}|${summary.slice(0, 120)}`;
      if (bucket.auditKeys.has(dedupKey)) return;
      bucket.auditKeys.add(dedupKey);
      if (bucket.audits.length < MAX_AUDITS_PER_NAV) {
        bucket.audits.push({
          id: this.nextIssueId++,
          ts: Date.now(),
          code,
          summary,
          ...(matchedReqId !== undefined ? { requestId: matchedReqId } : {}),
          ...(backendNodeId !== undefined ? { backendNodeId } : {}),
        });
      }
    }
  }

  getErrorCounts(): { readonly errorCount: number; readonly warningCount: number } {
    const bucket = this.current;
    let errorCount = bucket.networkErrors.length + bucket.pageErrors.length;
    let warningCount = 0;
    for (const c of bucket.consoleLogs) {
      if (c.level === "error") errorCount += 1;
      else if (c.level === "warning") warningCount += 1;
    }
    return { errorCount, warningCount };
  }

  getCurrentSummary(): {
    readonly consoleErrors: number;
    readonly consoleWarnings: number;
    readonly networkErrors: number;
    readonly pageErrors: number;
    readonly totalRequests: number;
    readonly auditIssues: number;
  } {
    const bucket = this.current;
    let consoleErrors = 0;
    let consoleWarnings = 0;
    for (const entry of bucket.consoleLogs) {
      if (entry.level === "error") consoleErrors += 1;
      else if (entry.level === "warning") consoleWarnings += 1;
    }
    return {
      consoleErrors,
      consoleWarnings,
      networkErrors: bucket.networkErrors.length,
      pageErrors: bucket.pageErrors.length,
      totalRequests: bucket.requests.length,
      auditIssues: bucket.audits.length,
    };
  }

  /** Lazily fetches redacted request/response headers & bounded UTF-8 body for one `reqId` (5s timeout). */
  async getNetworkDetail(reqId: number, signal?: AbortSignal): Promise<BrowserNetworkRequestDetail | null> {
    const entry = this.requestById.get(reqId);
    if (entry === undefined) return null;

    let requestBody: string | undefined;
    let responseBody: string | undefined;
    let bodyTruncated = false;

    if (entry.hasPostData && this.cdp.isAttached) {
      try {
        const post = await this.cdp.send<{ readonly postData?: string }>(
          "Network.getRequestPostData",
          { requestId: entry.cdpRequestId },
          {
            ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
            timeoutMs: BODY_FETCH_TIMEOUT_MS,
            ...(signal !== undefined ? { signal } : {}),
          },
        );
        if (typeof post.postData === "string") {
          if (post.postData.length > MAX_BODY_CHARS) {
            requestBody = post.postData.slice(0, MAX_BODY_CHARS);
            bodyTruncated = true;
          } else {
            requestBody = post.postData;
          }
        }
      } catch {
        // Post data evicted or unavailable.
      }
    }

    if (this.cdp.isAttached) {
      try {
        const resp = await this.cdp.send<{ readonly body?: string; readonly base64Encoded?: boolean }>(
          "Network.getResponseBody",
          { requestId: entry.cdpRequestId },
          {
            ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
            timeoutMs: BODY_FETCH_TIMEOUT_MS,
            ...(signal !== undefined ? { signal } : {}),
          },
        );
        if (typeof resp.body === "string") {
          if (resp.body.length === 0) {
            responseBody = "<empty response>";
          } else if (resp.base64Encoded === true) {
            const buf = Buffer.from(resp.body, "base64");
            if (isUtf8(buf)) {
              const decoded = buf.toString("utf8");
              if (decoded.length > MAX_BODY_CHARS) {
                responseBody = decoded.slice(0, MAX_BODY_CHARS);
                bodyTruncated = true;
              } else {
                responseBody = decoded;
              }
            } else {
              responseBody = `<binary data (${buf.byteLength} bytes)>`;
            }
          } else if (resp.body.length > MAX_BODY_CHARS) {
            responseBody = resp.body.slice(0, MAX_BODY_CHARS);
            bodyTruncated = true;
          } else {
            responseBody = resp.body;
          }
        }
      } catch {
        // Unread/evicted body (e.g. Cache-Control: no-store or timed out).
      }
    }

    return {
      reqId: entry.reqId,
      method: entry.method,
      url: entry.url,
      resourceType: entry.resourceType,
      statusCode: entry.statusCode,
      statusText: entry.statusText,
      mimeType: entry.mimeType,
      error: entry.error,
      requestHeaders: { ...entry.requestHeaders },
      responseHeaders: { ...entry.responseHeaders },
      ...(requestBody !== undefined ? { requestBody } : {}),
      ...(responseBody !== undefined ? { responseBody } : {}),
      ...(bodyTruncated ? { bodyTruncated: true } : {}),
    };
  }

  readSnapshot(options: {
    readonly tabId: string;
    readonly url: string;
    readonly level?: string;
    readonly navigationIndex?: number;
    readonly includeRequests?: boolean;
    readonly includeAudits?: boolean;
    readonly clear?: boolean;
  }): Record<string, unknown> {
    const navIdx = Math.max(0, Math.min(this.buckets.length - 1, Math.round(options.navigationIndex ?? 0)));
    const bucket = this.buckets[navIdx] ?? this.current;
    const consoleLogs = filterConsoleLogsByLevel(bucket.consoleLogs, options.level);
    const networkErrors = [...bucket.networkErrors];
    const pageErrors = [...bucket.pageErrors];
    let consoleErrors = 0;
    let consoleWarnings = 0;
    for (const entry of bucket.consoleLogs) {
      if (entry.level === "error") consoleErrors += 1;
      else if (entry.level === "warning") consoleWarnings += 1;
    }

    const requests =
      options.includeRequests === true
        ? bucket.requests.slice(-200).map((r) => ({
            reqId: r.reqId,
            ts: r.ts,
            method: r.method,
            url: r.url,
            resourceType: r.resourceType,
            statusCode: r.statusCode,
            mimeType: r.mimeType,
            error: r.error,
            encodedDataLength: r.encodedDataLength,
          }))
        : undefined;
    const audits = options.includeAudits === true ? [...bucket.audits] : undefined;

    if (options.clear === true) {
      this.buckets = [makeBucket(redactDiagnosticUrl(options.url, 2048))];
      this.requestIndex.clear();
      this.requestById.clear();
      this.onCountsChanged();
    }

    return {
      tabId: options.tabId,
      url: redactDiagnosticUrl(options.url, 2048),
      navigationIndex: navIdx,
      savedNavigations: this.buckets.length,
      consoleLogs,
      networkErrors,
      pageErrors,
      ...(requests !== undefined ? { requests } : {}),
      ...(audits !== undefined ? { audits } : {}),
      summary: {
        consoleErrors,
        consoleWarnings,
        networkErrors: networkErrors.length,
        pageErrors: pageErrors.length,
        totalRequests: bucket.requests.length,
        auditIssues: bucket.audits.length,
      },
    };
  }

  clear(): void {
    this.buckets = [makeBucket("about:blank")];
    this.requestIndex.clear();
    this.requestById.clear();
  }

  dispose(): void {
    this.unsubscribe();
    this.clear();
  }
}
