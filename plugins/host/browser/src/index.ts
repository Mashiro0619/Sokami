// Host plugin `browser`: pure Node/TS bridge for the desktop shell's isolated WebContentsView browser
// plus 7 dynamic Agent automation tools (`browser_tabs`, `browser_navigate`, `browser_snapshot`, `browser_act`,
// `browser_eval`, `browser_diagnostics`, `browser_screenshot`). Zero Electron/DOM imports.

import type { Context } from "@deepseek-ai/cordis";
import { isSokamiError, SokamiError } from "@sokami/contracts";
import type { ModelContentPart } from "@sokami/host-models/protocol";
import type { PlatformErrorCode } from "@sokami/host-platform/protocol";
import type { ResourceService } from "@sokami/host-resources";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-settings";
import type { ToolDefinition, ToolResult } from "@sokami/host-tools";
import { resolveGlobalProxyFromSettings } from "@sokami/safe-net";
import { z } from "zod";
import {
  type BrowserDiagnosticsResult,
  BrowserErrorCode,
  type BrowserScreenshotResult,
  BrowserSettingsKey,
  type BrowserSnapshotResult,
  type BrowserTabSummary,
  type BrowserTabsState,
} from "./protocol.ts";

export type {
  BrowserActKind,
  BrowserAuditIssue,
  BrowserConsoleEntry,
  BrowserConsoleLevel,
  BrowserDiagnosticsResult,
  BrowserDownloadEntry,
  BrowserNavigateAction,
  BrowserNetworkErrorEntry,
  BrowserNetworkRequestDetail,
  BrowserNetworkRequestSummary,
  BrowserPageErrorEntry,
  BrowserScreenshotAnnotation,
  BrowserScreenshotResult,
  BrowserSnapshotDelta,
  BrowserSnapshotElement,
  BrowserSnapshotResult,
  BrowserTabSummary,
  BrowserTabsState,
  BrowserWaitUntil,
} from "./protocol.ts";
export { BrowserErrorCode, BrowserSettingsKey } from "./protocol.ts";

export const name = "browser";
export const inject = ["platform", "rpc", "tools", "settings"] as const;
export const Config = z.strictObject({});

const MODEL_IMAGE_MAX_DIMENSION = 1600;
const MODEL_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const MAX_EVAL_ARGS_BYTES = 128 * 1024;
const LOCAL_HOST_RE =
  /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|[a-z0-9-]+\.localhost)(?::\d+)?(?:[/?#].*)?$/iu;
const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#].*)?$/u;
const DOMAIN_PORT_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+:\d+(?:[/?#].*)?$/iu;
const SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/iu;

function normalizeTargetUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "about:blank") return "about:blank";
  if (LOCAL_HOST_RE.test(trimmed) || IPV4_HOST_RE.test(trimmed)) return `http://${trimmed}`;
  if (DOMAIN_PORT_RE.test(trimmed)) return `https://${trimmed}`;
  if (SCHEME_PREFIX_RE.test(trimmed)) return trimmed;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  return `https://${trimmed}`;
}

const tabIdSchema = z.string().min(1).max(64);
const urlSchema = z.string().min(1).max(8192);
const levelSchema = z.enum(["error", "warning", "info", "debug"]);
const navActionSchema = z.enum(["goto", "back", "forward", "reload", "stop"]);
const waitUntilSchema = z.enum(["commit", "domcontentloaded", "load"]);
const formatSchema = z.enum(["png", "jpeg"]);

const emptyParams = z.strictObject({});
const createTabParams = z.strictObject({
  url: urlSchema.exactOptional(),
  ephemeral: z.boolean().exactOptional(),
  activate: z.boolean().exactOptional(),
  reveal: z.boolean().exactOptional(),
});
const activateTabParams = z.strictObject({
  tabId: tabIdSchema,
  reveal: z.boolean().exactOptional(),
});
const closeTabParams = z.strictObject({
  tabId: tabIdSchema.exactOptional(),
});
const navigateParams = z.strictObject({
  tabId: tabIdSchema.exactOptional(),
  action: navActionSchema.exactOptional(),
  url: urlSchema.exactOptional(),
  waitUntil: waitUntilSchema.exactOptional(),
  timeoutMs: z.number().int().min(1_000).max(30_000).exactOptional(),
  reveal: z.boolean().exactOptional(),
});
const diagnosticsParams = z.strictObject({
  tabId: tabIdSchema.exactOptional(),
  level: levelSchema.exactOptional(),
  clear: z.boolean().exactOptional(),
});
const clearDataParams = z.strictObject({
  tabId: tabIdSchema.exactOptional(),
});
const screenshotParams = z.strictObject({
  tabId: tabIdSchema.exactOptional(),
  format: formatSchema.exactOptional(),
  quality: z.number().int().min(20).max(100).exactOptional(),
});
const openDevToolsParams = z.strictObject({
  tabId: tabIdSchema.exactOptional(),
});

// Tool schemas (lenient optional for LLM JSON inputs).
const tabsToolSchema = z.strictObject({
  action: z.enum(["list", "create", "activate", "close"]).optional(),
  tabId: tabIdSchema.optional(),
  url: urlSchema.optional(),
  ephemeral: z.boolean().optional(),
  activate: z.boolean().optional(),
});

const navigateToolSchema = z.strictObject({
  tabId: tabIdSchema.optional(),
  action: navActionSchema.optional(),
  url: urlSchema.optional(),
  waitUntil: waitUntilSchema.optional(),
  timeoutMs: z.number().min(1_000).max(30_000).optional(),
});

const snapshotToolSchema = z.strictObject({
  tabId: tabIdSchema.optional(),
  includeAxTree: z.boolean().optional(),
  includeText: z.boolean().optional(),
  includeCursorInteractive: z.boolean().optional(),
  includeIframes: z.boolean().optional(),
  modalScope: z.boolean().optional(),
  full: z.boolean().optional(),
  selector: z.string().min(1).max(512).optional(),
  maxNodes: z.number().int().min(10).max(400).optional(),
  maxTextChars: z.number().int().min(200).max(32_000).optional(),
});

const fillFieldSchema = z.strictObject({
  ref: z.string().min(1).max(32).optional(),
  selector: z.string().min(1).max(512).optional(),
  value: z.string().max(64_000),
});

const actToolSchema = z.strictObject({
  tabId: tabIdSchema.optional(),
  kind: z.enum([
    "click",
    "dblclick",
    "hover",
    "fill",
    "fill_form",
    "type",
    "press",
    "select",
    "scroll",
    "wait",
    "dialog",
    "upload",
    "downloads",
  ]),
  ref: z.string().min(1).max(32).optional(),
  selector: z.string().min(1).max(512).optional(),
  x: z.number().min(0).max(100_000).optional(),
  y: z.number().min(0).max(100_000).optional(),
  value: z.string().max(64_000).optional(),
  fields: z.array(fillFieldSchema).min(1).max(50).optional(),
  key: z.string().min(1).max(64).optional(),
  deltaX: z.number().min(-50_000).max(50_000).optional(),
  deltaY: z.number().min(-50_000).max(50_000).optional(),
  waitMs: z.number().min(50).max(10_000).optional(),
  waitForSelector: z.string().min(1).max(512).optional(),
  waitForNetworkIdle: z.boolean().optional(),
  dialogAction: z.enum(["accept", "dismiss"]).optional(),
  promptText: z.string().max(4_000).optional(),
  files: z.array(z.string().min(1).max(4096)).min(1).max(20).optional(),
  claim: z.boolean().optional(),
  force: z.boolean().optional(),
  timeoutMs: z.number().min(500).max(20_000).optional(),
});

const evalToolSchema = z.strictObject({
  tabId: tabIdSchema.optional(),
  expression: z.string().min(1).max(16_384),
  args: z
    .array(z.unknown())
    .max(16)
    .refine((arr) => {
      try {
        return Buffer.byteLength(JSON.stringify(arr), "utf8") <= MAX_EVAL_ARGS_BYTES;
      } catch {
        return false;
      }
    }, `args must be JSON-serializable and <= ${MAX_EVAL_ARGS_BYTES} bytes`)
    .optional(),
  timeoutMs: z.number().min(500).max(10_000).optional(),
});

const diagnosticsToolSchema = z.strictObject({
  tabId: tabIdSchema.optional(),
  level: levelSchema.optional(),
  navigationIndex: z.number().int().min(0).max(24).optional(),
  includeRequests: z.boolean().optional(),
  includeAudits: z.boolean().optional(),
  requestId: z.number().int().min(1).optional(),
  clear: z.boolean().optional(),
});

const screenshotToolSchema = z.strictObject({
  tabId: tabIdSchema.optional(),
  format: formatSchema.optional(),
  quality: z.number().int().min(20).max(100).optional(),
  fullPage: z.boolean().optional(),
  ref: z.string().min(1).max(32).optional(),
  selector: z.string().min(1).max(512).optional(),
  annotate: z.boolean().optional(),
});

/** Maps `platform.browser_*` errors into clean domain `browser.*` `SokamiError` codes. */
export function mapBrowserError(error: unknown): SokamiError {
  if (isSokamiError(error)) {
    const code = error.code as PlatformErrorCode | string;
    switch (code) {
      case "platform.browser_unavailable":
      case "platform.unavailable":
        return new SokamiError(BrowserErrorCode.unavailable, error.message, { cause: error });
      case "platform.browser_blocked":
        return new SokamiError(BrowserErrorCode.blocked, error.message, { cause: error });
      case "platform.browser_not_found":
        return new SokamiError(BrowserErrorCode.notFound, error.message, { cause: error });
      case "platform.browser_timeout":
        return new SokamiError(BrowserErrorCode.timeout, error.message, { cause: error });
      case "platform.browser_failed":
        return new SokamiError(BrowserErrorCode.failed, error.message, { cause: error });
      default:
        return error;
    }
  }
  return new SokamiError(BrowserErrorCode.failed, error instanceof Error ? error.message : String(error), {
    cause: error,
  });
}

function toolErr(message: string, interrupted = false): ToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
    outcome: interrupted ? "interrupted" : "error",
  };
}

function formatTabLine(tab: BrowserTabSummary, activeTabId: string | null): string {
  const active = tab.id === activeTabId ? "* " : "  ";
  const flags: string[] = [];
  if (tab.ephemeral) flags.push("incognito");
  if (tab.loading) flags.push("loading");
  if (tab.errorCount > 0) flags.push(`${tab.errorCount} errors`);
  if (tab.warningCount > 0) flags.push(`${tab.warningCount} warnings`);
  const suffix = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
  const title = tab.title.trim() !== "" ? ` "${tab.title.trim().slice(0, 80)}"` : "";
  return `${active}${tab.id}${title} — ${tab.url}${suffix}${tab.lastError ? ` (lastError: ${tab.lastError})` : ""}`;
}

function formatSnapshotText(snap: BrowserSnapshotResult): string {
  const lines: string[] = [
    `Tab: ${snap.tabId}${snap.revision !== undefined ? ` (rev ${snap.revision})` : ""}`,
    `URL: ${snap.url}`,
    `Title: ${snap.title || "(untitled)"}`,
    `Viewport: ${snap.viewport.width}x${snap.viewport.height} (scroll ${snap.viewport.scrollX}, ${snap.viewport.scrollY})`,
  ];
  if (snap.modalScoped === true) {
    lines.push("Scope: Active aria-modal dialog (pass modalScope: false for full page).");
  }
  if (!snap.selectorFound) {
    lines.push("Note: Requested CSS selector did not match any element.");
  }
  if (snap.delta?.kind === "unchanged") {
    lines.push("", `No changes since snapshot rev ${snap.delta.baseRevision ?? "?"}. Pass full: true to re-emit.`);
    return lines.join("\n");
  }
  if (snap.delta?.kind === "delta") {
    lines.push("", `Delta since rev ${snap.delta.baseRevision ?? "?"} -> rev ${snap.delta.revision}:`);
    if (snap.delta.addedRefs?.length) lines.push(`  Added refs: ${snap.delta.addedRefs.join(", ")}`);
    if (snap.delta.changedRefs?.length) lines.push(`  Changed refs: ${snap.delta.changedRefs.join(", ")}`);
    if (snap.delta.removedRefs?.length) lines.push(`  Removed refs: ${snap.delta.removedRefs.join(", ")}`);
    if (snap.delta.treeChange !== undefined) {
      lines.push(
        `  Tree splice at line ${snap.delta.treeChange.startLine} (-${snap.delta.treeChange.deleteCount} / +${snap.delta.treeChange.lines.length}):`,
      );
      for (const l of snap.delta.treeChange.lines.slice(0, 120)) {
        lines.push(`    + ${l}`);
      }
    }
  }
  if (snap.elements.length > 0) {
    lines.push("", `Interactive elements (${snap.elements.length}):`);
    for (const el of snap.elements) {
      const parts = [`${el.ref} [${el.role}]`];
      if (el.name !== "") parts.push(JSON.stringify(el.name));
      if (el.value !== undefined && el.value !== "") parts.push(`value=${JSON.stringify(el.value)}`);
      if (el.href !== undefined && el.href !== "") parts.push(`href=${el.href}`);
      const flags: string[] = [];
      if (el.disabled) flags.push("disabled");
      if (el.checked) flags.push("checked");
      if (el.expanded) flags.push("expanded");
      if (flags.length > 0) parts.push(`(${flags.join(", ")})`);
      if (el.hint !== undefined && el.hint !== "") parts.push(`{${el.hint}}`);
      lines.push(`  ${parts.join(" ")}`);
    }
  } else {
    lines.push("", "Interactive elements: none visible.");
  }
  if (snap.axTree !== undefined && snap.axTree !== "") {
    lines.push(
      "",
      `Accessibility tree (${snap.axNodeCount ?? 0} nodes${snap.axTruncated ? ", truncated" : ""}):`,
      snap.axTree,
    );
  }
  if (snap.text !== "") {
    lines.push("", `Page text${snap.textTruncated ? " (truncated)" : ""}:`, snap.text);
  }
  return lines.join("\n");
}

function formatDiagnosticsText(diag: BrowserDiagnosticsResult): string {
  if (diag.requestDetail !== undefined) {
    const d = diag.requestDetail;
    const lines = [
      `Tab: ${diag.tabId} | Request #${d.reqId}`,
      `${d.method} ${d.url}`,
      `Status: ${d.statusCode !== null ? `${d.statusCode} ${d.statusText}`.trim() : (d.error ?? "pending")} [${d.resourceType}${d.mimeType ? `, ${d.mimeType}` : ""}]`,
      "",
      "Request headers (redacted):",
      ...Object.entries(d.requestHeaders).map(([k, v]) => `  ${k}: ${v}`),
      "",
      "Response headers (redacted):",
      ...Object.entries(d.responseHeaders).map(([k, v]) => `  ${k}: ${v}`),
    ];
    if (d.requestBody !== undefined) {
      lines.push("", "Request body:", d.requestBody);
    }
    if (d.responseBody !== undefined) {
      lines.push("", `Response body${d.bodyTruncated ? " (truncated)" : ""}:`, d.responseBody);
    }
    return lines.join("\n");
  }
  const s = diag.summary;
  const navSuffix =
    diag.navigationIndex !== undefined
      ? ` [nav ${diag.navigationIndex}/${Math.max(1, diag.savedNavigations ?? 1) - 1}]`
      : "";
  const lines: string[] = [
    `Tab: ${diag.tabId} (${diag.url})${navSuffix}`,
    `Summary: ${s.consoleErrors} console errors, ${s.consoleWarnings} warnings, ${s.networkErrors} network errors, ${s.pageErrors} page errors${s.totalRequests !== undefined ? `, ${s.totalRequests} requests` : ""}${s.auditIssues ? `, ${s.auditIssues} audits` : ""}`,
  ];
  if (diag.pendingDialog !== undefined && diag.pendingDialog !== null) {
    lines.push(`Pending JS dialog: [${diag.pendingDialog.type}] ${diag.pendingDialog.message}`);
  }
  if (diag.pageErrors.length > 0) {
    lines.push("", `Page errors (${diag.pageErrors.length}):`);
    for (const e of diag.pageErrors) {
      lines.push(`  [${e.kind}] ${e.message} (${e.url})`);
    }
  }
  if (diag.networkErrors.length > 0) {
    lines.push("", `Network errors (${diag.networkErrors.length}):`);
    for (const e of diag.networkErrors) {
      const status = e.statusCode !== null ? `HTTP ${e.statusCode}` : e.error;
      lines.push(`  ${e.method} ${e.url} -> ${status} [${e.resourceType}]`);
    }
  }
  if (diag.requests !== undefined && diag.requests.length > 0) {
    lines.push("", `Network requests (${diag.requests.length}):`);
    for (const r of diag.requests) {
      const status = r.statusCode !== null ? `HTTP ${r.statusCode}` : (r.error ?? "pending");
      lines.push(`  #${r.reqId} ${r.method} ${r.url} -> ${status} [${r.resourceType}] (${r.encodedDataLength}B)`);
    }
  }
  if (diag.audits !== undefined && diag.audits.length > 0) {
    lines.push("", `Chromium Audits issues (${diag.audits.length}):`);
    for (const a of diag.audits) {
      lines.push(`  #${a.id} [${a.code}] ${a.summary}`);
    }
  }
  if (diag.consoleLogs.length > 0) {
    lines.push("", `Console logs (${diag.consoleLogs.length}):`);
    for (const c of diag.consoleLogs) {
      const loc = c.source !== "" ? ` (${c.source}:${c.line})` : "";
      lines.push(`  [${c.level}] ${c.message}${loc}`);
    }
  }
  if (diag.downloads !== undefined && diag.downloads.length > 0) {
    lines.push("", `Downloads (${diag.downloads.length}):`);
    for (const d of diag.downloads) {
      lines.push(`  ${d.id} ${d.filename} [${d.state}] (${d.receivedBytes}/${d.totalBytes}B) -> ${d.savePath}`);
    }
  }
  if (
    diag.pageErrors.length === 0 &&
    diag.networkErrors.length === 0 &&
    diag.consoleLogs.length === 0 &&
    (diag.requests?.length ?? 0) === 0 &&
    (diag.audits?.length ?? 0) === 0
  ) {
    lines.push("", "No diagnostics recorded.");
  }
  return lines.join("\n");
}

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.settings.declare(BrowserSettingsKey.enabled, {
    schema: z.boolean(),
    default: true,
  });

  let resources: Pick<ResourceService, "createFromBuffer" | "ensureImageVariant" | "delete"> | undefined;
  ctx.plugin({
    name: "browser-resources",
    inject: ["resources"],
    apply(inner: Context) {
      resources = inner.resources;
      inner.effect(() => () => {
        resources = undefined;
      });
    },
  });

  // Sync Sokami's global outbound proxy settings (`models.proxyMode`/`proxyUrl`/`noProxy`) to Electron's built-in
  // browser sessions & desktop updater on startup and whenever proxy settings change (F-P1-20 / BR-1).
  ctx.plugin({
    name: "browser-proxy-sync",
    inject: ["models"],
    apply(inner: Context) {
      let pushedOnce = false;
      const pushProxy = (initial = false): void => {
        if (ctx.platform.supportsBrowser === false) return;
        const proxy = resolveGlobalProxyFromSettings(inner.settings);
        // Electron's browser partition defaults to system proxy; avoid an unnecessary startup IPC
        // round-trip (and headless/test platform noise) until a non-default proxy is configured or changed.
        if (initial && !pushedOnce && proxy.mode === "system" && proxy.noProxy === undefined) return;
        pushedOnce = true;
        void ctx.platform
          .browserCall("setProxy", {
            mode: proxy.mode,
            ...(proxy.mode === "custom" ? { url: proxy.url } : {}),
            ...(proxy.mode !== "direct" && proxy.noProxy !== undefined ? { noProxy: proxy.noProxy } : {}),
          })
          .catch(() => {});
      };
      pushProxy(true);
      inner.settings.watch("models.proxyMode", () => pushProxy(false));
      inner.settings.watch("models.proxyUrl", () => pushProxy(false));
      inner.settings.watch("models.noProxy", () => pushProxy(false));
    },
  });

  async function callPlatform<T>(
    action: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      return await ctx.platform.browserCall<T>(action, params, {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      throw mapBrowserError(error);
    }
  }

  const latestTabsById = new Map<string, BrowserTabSummary>();
  let latestActiveTabId: string | null = null;
  let latestTabsRevision = 0;
  const sessionTabHints = new Map<string, string>();
  interface ViewportScreenshotGeometry {
    readonly tabId: string;
    readonly url: string;
    readonly origW: number;
    readonly origH: number;
    readonly scaledW: number;
    readonly scaledH: number;
    readonly dpr: number;
    readonly cssW: number;
    readonly cssH: number;
  }
  const lastViewportShot = new Map<string, ViewportScreenshotGeometry>();
  const lastActExpectation = new Map<
    string,
    {
      readonly tabId: string | null;
      readonly expectedOrigin: string | null;
      readonly allowPersistent: boolean;
      readonly readOnly: boolean;
    }
  >();

  const clearViewportShotsForTab = (tabId: string): void => {
    for (const [k, v] of lastViewportShot) {
      if (v.tabId === tabId) lastViewportShot.delete(k);
    }
  };

  const rememberViewportShot = (sessionId: string, geom: ViewportScreenshotGeometry): void => {
    if (geom.scaledW <= 0 || geom.scaledH <= 0 || geom.cssW <= 0 || geom.cssH <= 0) return;
    const key = `${sessionId}:${geom.tabId}`;
    lastViewportShot.delete(key);
    lastViewportShot.set(key, geom);
    if (lastViewportShot.size > 64) {
      const oldest = lastViewportShot.keys().next().value;
      if (oldest !== undefined) lastViewportShot.delete(oldest);
    }
  };

  const originOfBrowserUrl = (raw: string): string | null => {
    if (raw === "" || raw === "about:blank") return "about:blank";
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
    } catch {
      return null;
    }
  };

  const resolveHintedTabId = (explicitTabId: unknown, sessionId?: string): string | null => {
    if (typeof explicitTabId === "string" && explicitTabId !== "") return explicitTabId;
    if (sessionId !== undefined) {
      const hinted = sessionTabHints.get(sessionId);
      if (hinted !== undefined && latestTabsById.has(hinted)) return hinted;
    }
    return latestActiveTabId;
  };

  const isLocalBrowserUrl = (raw: string): boolean => {
    try {
      const h = new URL(raw).hostname.replace(/^\[|\]$/gu, "").toLowerCase();
      return h === "localhost" || h.endsWith(".localhost") || h === "127.0.0.1" || h === "::1";
    } catch {
      return false;
    }
  };

  ctx.platform.onBrowserEvent((event, payload) => {
    if (event === "tabsChanged" && typeof payload === "object" && payload !== null) {
      const state = payload as BrowserTabsState;
      if (!Number.isSafeInteger(state.revision) || state.revision <= latestTabsRevision || !Array.isArray(state.tabs))
        return;
      latestTabsRevision = state.revision;
      latestTabsById.clear();
      for (const t of state.tabs) latestTabsById.set(t.id, t);
      latestActiveTabId = typeof state.activeTabId === "string" ? state.activeTabId : null;
      for (const [sid, tid] of sessionTabHints) {
        if (!latestTabsById.has(tid)) sessionTabHints.delete(sid);
      }
      for (const [key, geom] of lastViewportShot) {
        const current = latestTabsById.get(geom.tabId);
        if (current === undefined || (current.url !== "" && current.url !== geom.url)) {
          lastViewportShot.delete(key);
        }
      }
      ctx.rpc.notifyOrigin("local", "browser/tabsChanged", state);
    } else if (event === "reveal" && typeof payload === "object" && payload !== null) {
      const tabId = (payload as { tabId?: unknown }).tabId;
      if (typeof tabId === "string" && tabId !== "") {
        ctx.rpc.notifyOrigin("local", "browser/reveal", { tabId });
      }
    }
  });

  // RPC methods for local desktop clients only (`allowRemote` defaults to `false`).
  ctx.rpc.method("browser/listTabs", {
    params: emptyParams,
    handler: (_params, call) => callPlatform<BrowserTabsState>("listTabs", {}, undefined, call.signal),
  });
  ctx.rpc.method("browser/createTab", {
    params: createTabParams,
    handler: (params, call) =>
      callPlatform<{ tab: BrowserTabSummary; activeTabId: string | null }>(
        "createTab",
        { ...params },
        25_000,
        call.signal,
      ),
  });
  ctx.rpc.method("browser/activateTab", {
    params: activateTabParams,
    handler: (params, call) =>
      callPlatform<{ tab: BrowserTabSummary; activeTabId: string | null }>(
        "activateTab",
        { ...params },
        undefined,
        call.signal,
      ),
  });
  ctx.rpc.method("browser/closeTab", {
    params: closeTabParams,
    handler: (params, call) =>
      callPlatform<{ closed: boolean; activeTabId: string | null }>("closeTab", { ...params }, undefined, call.signal),
  });
  ctx.rpc.method("browser/navigate", {
    params: navigateParams,
    handler: (params, call) =>
      callPlatform<{ tab: BrowserTabSummary; activeTabId: string | null }>(
        "navigate",
        { ...params },
        (params.timeoutMs ?? 15_000) + 10_000,
        call.signal,
      ),
  });
  ctx.rpc.method("browser/diagnostics", {
    params: diagnosticsParams,
    handler: (params, call) =>
      callPlatform<BrowserDiagnosticsResult>("diagnostics", { ...params }, undefined, call.signal),
  });
  ctx.rpc.method("browser/clearData", {
    params: clearDataParams,
    handler: (params, call) => callPlatform<{ cleared: boolean }>("clearData", { ...params }, undefined, call.signal),
  });
  ctx.rpc.method("browser/screenshot", {
    params: screenshotParams,
    handler: (params, call) => callPlatform<BrowserScreenshotResult>("screenshot", { ...params }, 10_000, call.signal),
  });
  ctx.rpc.method("browser/openDevTools", {
    params: openDevToolsParams,
    handler: (params, call) =>
      callPlatform<{ opened: boolean; tabId: string }>("openDevTools", { ...params }, undefined, call.signal),
  });

  // 7 dynamic Agent browser automation tools.
  const browserTabsTool: ToolDefinition = {
    name: "browser_tabs",
    description:
      "List, create (optionally incognito/ephemeral), activate, or close tabs in Sokami's isolated built-in browser.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["list", "create", "activate", "close"], description: "Defaults to 'list'." },
        tabId: { type: "string", description: "Target tab ID for activate/close." },
        url: { type: "string", description: "Optional http(s):// URL when creating a tab." },
        ephemeral: {
          type: "boolean",
          description: "When true, use an in-memory incognito partition cleared on close.",
        },
        activate: { type: "boolean", description: "Whether to focus the created tab (default true)." },
      },
    },
    category: "write",
    concurrency: "exclusive",
    describeTarget: (args) => {
      const action = typeof args.action === "string" ? args.action : "list";
      const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
      if (action === "create" && rawUrl !== "") {
        const normalized = normalizeTargetUrl(rawUrl);
        if (normalized !== "about:blank") {
          return { kind: "network_fetch", url: normalized, summary: `Open browser tab ${normalized.slice(0, 120)}` };
        }
      }
      return {
        kind: "meta",
        readOnly: action === "list" || action === "activate",
        summary: `Browser tabs: ${action}`,
      };
    },
    execute: async (rawArgs, execCtx) => {
      const parsed = tabsToolSchema.safeParse(rawArgs);
      if (!parsed.success) return toolErr(`Invalid browser_tabs arguments: ${parsed.error.message}`);
      const action = parsed.data.action ?? "list";
      try {
        if (action === "list") {
          const state = await callPlatform<BrowserTabsState>("listTabs", {}, undefined, execCtx.signal);
          const text =
            state.tabs.length === 0
              ? "No built-in browser tabs are open."
              : state.tabs.map((t) => formatTabLine(t, state.activeTabId)).join("\n");
          return { content: [{ type: "text", text }], isError: false, details: { count: state.tabs.length } };
        }
        if (action === "create") {
          const res = await callPlatform<{ tab: BrowserTabSummary; activeTabId: string | null }>(
            "createTab",
            {
              ...(parsed.data.url !== undefined ? { url: parsed.data.url } : {}),
              ...(parsed.data.ephemeral !== undefined ? { ephemeral: parsed.data.ephemeral } : {}),
              ...(parsed.data.activate !== undefined ? { activate: parsed.data.activate } : {}),
              sessionId: execCtx.sessionId,
              reveal: true,
            },
            25_000,
            execCtx.signal,
          );
          sessionTabHints.set(execCtx.sessionId, res.tab.id);
          return {
            content: [{ type: "text", text: `Opened tab:\n${formatTabLine(res.tab, res.activeTabId)}` }],
            isError: false,
            details: { tabId: res.tab.id, url: res.tab.url },
          };
        }
        if (action === "activate") {
          if (parsed.data.tabId === undefined) return toolErr("browser_tabs activate requires tabId.");
          const res = await callPlatform<{ tab: BrowserTabSummary; activeTabId: string | null }>(
            "activateTab",
            {
              tabId: parsed.data.tabId,
              sessionId: execCtx.sessionId,
              reveal: true,
            },
            undefined,
            execCtx.signal,
          );
          sessionTabHints.set(execCtx.sessionId, res.tab.id);
          return {
            content: [{ type: "text", text: `Activated tab:\n${formatTabLine(res.tab, res.activeTabId)}` }],
            isError: false,
            details: { tabId: res.tab.id },
          };
        }
        const res = await callPlatform<{ closed: boolean; activeTabId: string | null }>(
          "closeTab",
          {
            ...(parsed.data.tabId !== undefined ? { tabId: parsed.data.tabId } : {}),
            sessionId: execCtx.sessionId,
          },
          undefined,
          execCtx.signal,
        );
        return {
          content: [
            {
              type: "text",
              text: res.closed
                ? `Closed tab. Active tab: ${res.activeTabId ?? "none"}.`
                : "No matching browser tab to close.",
            },
          ],
          isError: false,
        };
      } catch (error) {
        return toolErr(`browser_tabs failed: ${mapBrowserError(error).message}`, execCtx.signal.aborted);
      }
    },
  };

  const browserNavigateTool: ToolDefinition = {
    name: "browser_navigate",
    description:
      "Navigate Sokami's isolated built-in browser (goto an http/https URL including localhost dev servers, or back/forward/reload/stop). Dangerous schemes (file:, sokami:, javascript:, data:) and cloud metadata endpoints are blocked.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        tabId: { type: "string", description: "Target tab ID (defaults to active tab; auto-creates one on goto)." },
        action: {
          type: "string",
          enum: ["goto", "back", "forward", "reload", "stop"],
          description: "Defaults to 'goto'.",
        },
        url: { type: "string", description: "Target http(s):// URL (required when action is 'goto')." },
        waitUntil: { type: "string", enum: ["commit", "domcontentloaded", "load"], description: "Defaults to 'load'." },
        timeoutMs: { type: "number", description: "Max wait time in ms (1000..30000, default 15000)." },
      },
    },
    category: "write",
    concurrency: "exclusive",
    describeTarget: (args) => {
      const action = typeof args.action === "string" ? args.action : "goto";
      const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
      if (action === "goto" && rawUrl !== "") {
        const normalized = normalizeTargetUrl(rawUrl);
        if (normalized !== "about:blank") {
          return { kind: "network_fetch", url: normalized, summary: `Browse URL ${normalized.slice(0, 120)}` };
        }
      }
      return { kind: "meta", readOnly: action === "stop", summary: `Browser navigate: ${action}` };
    },
    execute: async (rawArgs, execCtx) => {
      const parsed = navigateToolSchema.safeParse(rawArgs);
      if (!parsed.success) return toolErr(`Invalid browser_navigate arguments: ${parsed.error.message}`);
      try {
        const timeoutMs = parsed.data.timeoutMs ?? 15_000;
        const res = await callPlatform<{ tab: BrowserTabSummary; activeTabId: string | null }>(
          "navigate",
          {
            ...(parsed.data.tabId !== undefined ? { tabId: parsed.data.tabId } : {}),
            ...(parsed.data.action !== undefined ? { action: parsed.data.action } : {}),
            ...(parsed.data.url !== undefined ? { url: parsed.data.url } : {}),
            ...(parsed.data.waitUntil !== undefined ? { waitUntil: parsed.data.waitUntil } : {}),
            sessionId: execCtx.sessionId,
            timeoutMs,
            reveal: true,
          },
          timeoutMs + 10_000,
          execCtx.signal,
        );
        sessionTabHints.set(execCtx.sessionId, res.tab.id);
        clearViewportShotsForTab(res.tab.id);
        return {
          content: [{ type: "text", text: formatTabLine(res.tab, res.activeTabId) }],
          isError: false,
          details: { tabId: res.tab.id, url: res.tab.url, title: res.tab.title, errorCount: res.tab.errorCount },
        };
      } catch (error) {
        return toolErr(`browser_navigate failed: ${mapBrowserError(error).message}`, execCtx.signal.aborted);
      }
    },
  };

  const browserSnapshotTool: ToolDefinition = {
    name: "browser_snapshot",
    description:
      "Inspect the current built-in browser page via persistent CDP 1.3: returns durable @eN refs (Shadow DOM, iframes/OOPIF, cursor-interactive controls, aria-modal scoping, disambiguation hints), compact AXTree (with incremental delta mode), and password-redacted page text.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        tabId: { type: "string", description: "Target tab ID (defaults to active tab)." },
        includeAxTree: { type: "boolean", description: "Include compact accessibility tree (default true)." },
        includeText: { type: "boolean", description: "Include visible page innerText (default true)." },
        includeCursorInteractive: {
          type: "boolean",
          description: "Include non-semantic cursor:pointer / clickable controls (default true).",
        },
        includeIframes: { type: "boolean", description: "Inline same-process and OOPIF iframes (default true)." },
        modalScope: {
          type: "boolean",
          description: "Scope snapshot to the topmost visible aria-modal dialog when present (default true).",
        },
        full: {
          type: "boolean",
          description: "Force a full snapshot instead of an incremental delta against the last revision.",
        },
        selector: { type: "string", description: "Optional CSS selector to scope the snapshot." },
        maxNodes: { type: "number", description: "Max AX tree nodes (10..400, default 160)." },
        maxTextChars: { type: "number", description: "Max page text characters (200..32000, default 8000)." },
      },
    },
    category: "read",
    concurrency: "exclusive",
    describeTarget: (args) => ({
      kind: "meta",
      summary: `Snapshot browser page${typeof args.selector === "string" ? ` (${args.selector.slice(0, 60)})` : ""}`,
    }),
    execute: async (rawArgs, execCtx) => {
      const parsed = snapshotToolSchema.safeParse(rawArgs);
      if (!parsed.success) return toolErr(`Invalid browser_snapshot arguments: ${parsed.error.message}`);
      try {
        const snap = await callPlatform<BrowserSnapshotResult>(
          "snapshot",
          { ...parsed.data, sessionId: execCtx.sessionId },
          15_000,
          execCtx.signal,
        );
        return {
          content: [{ type: "text", text: formatSnapshotText(snap) }],
          isError: false,
          details: { tabId: snap.tabId, url: snap.url, elementCount: snap.elements.length },
        };
      } catch (error) {
        return toolErr(`browser_snapshot failed: ${mapBrowserError(error).message}`, execCtx.signal.aborted);
      }
    },
  };

  const browserActTool: ToolDefinition = {
    name: "browser_act",
    description:
      "Interact with a page in Sokami's built-in browser via CDP 1.3 (durable @eN ref, CSS selector, or x/y) with occlusion hit-test and WaitForHelper DOM/nav settle. Supports click, dblclick, hover, fill, fill_form, type, press, select, scroll, wait (including waitForNetworkIdle), dialog (accept/dismiss JS alert/confirm/prompt), upload (set file input), and downloads (inspect/claim isolated downloads).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: {
        tabId: { type: "string", description: "Target tab ID (defaults to active tab)." },
        kind: {
          type: "string",
          enum: [
            "click",
            "dblclick",
            "hover",
            "fill",
            "fill_form",
            "type",
            "press",
            "select",
            "scroll",
            "wait",
            "dialog",
            "upload",
            "downloads",
          ],
        },
        ref: { type: "string", description: "Element reference from browser_snapshot (e.g. '@e3')." },
        selector: { type: "string", description: "CSS selector alternative to ref." },
        x: { type: "number", description: "Viewport X coordinate." },
        y: { type: "number", description: "Viewport Y coordinate." },
        value: { type: "string", description: "Text value for fill/type or option value/label for select." },
        fields: {
          type: "array",
          description: "Batch fields for kind='fill_form': [{ ref?, selector?, value }].",
          items: {
            type: "object",
            properties: {
              ref: { type: "string" },
              selector: { type: "string" },
              value: { type: "string" },
            },
            required: ["value"],
          },
        },
        key: { type: "string", description: "Key or combo for press (e.g. 'Enter', 'Escape', 'Control+a')." },
        deltaX: { type: "number", description: "Horizontal scroll delta in px." },
        deltaY: { type: "number", description: "Vertical scroll delta in px (default 480)." },
        waitMs: { type: "number", description: "Fixed wait duration in ms (50..10000)." },
        waitForSelector: { type: "string", description: "Wait until this CSS selector matches in the DOM." },
        waitForNetworkIdle: { type: "boolean", description: "For kind='wait', wait until network is quiet for 500ms." },
        dialogAction: { type: "string", enum: ["accept", "dismiss"], description: "For kind='dialog'." },
        promptText: { type: "string", description: "Optional prompt input text for kind='dialog'." },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Absolute local file paths for kind='upload' (always requires user approval).",
        },
        claim: { type: "boolean", description: "For kind='downloads', claim the next completed download entry." },
        force: {
          type: "boolean",
          description: "Bypass occlusion hit-test check when an intentional overlay covers target.",
        },
        timeoutMs: { type: "number", description: "Max wait timeout in ms (500..20000)." },
      },
    },
    category: "write",
    concurrency: "exclusive",
    describeTarget: (args, _cwd, sessionId) => {
      const kind = typeof args.kind === "string" ? args.kind : "act";
      const target =
        typeof args.ref === "string"
          ? args.ref
          : typeof args.selector === "string"
            ? args.selector.slice(0, 60)
            : typeof args.waitForSelector === "string"
              ? args.waitForSelector.slice(0, 60)
              : "";
      const isReadOnlyAct = kind === "wait" || kind === "scroll" || kind === "hover" || kind === "downloads";
      const isUpload = kind === "upload";
      const uploadFiles =
        isUpload && Array.isArray(args.files)
          ? args.files.filter((f): f is string => typeof f === "string" && f.trim() !== "")
          : [];
      const uploadListPreview =
        uploadFiles.length > 0
          ? `${uploadFiles.slice(0, 6).join(", ")}${uploadFiles.length > 6 ? `, +${uploadFiles.length - 6} more` : ""}`
          : "(no files specified)";
      const requestedTabId = resolveHintedTabId(args.tabId, sessionId);
      const tabInfo = requestedTabId !== null ? latestTabsById.get(requestedTabId) : undefined;
      const unknownTab = !isReadOnlyAct && tabInfo === undefined;
      const isPersistentNonLocal =
        !isReadOnlyAct &&
        tabInfo !== undefined &&
        !tabInfo.ephemeral &&
        tabInfo.url !== "" &&
        tabInfo.url !== "about:blank" &&
        !isLocalBrowserUrl(tabInfo.url);
      if (sessionId !== undefined) {
        lastActExpectation.set(sessionId, {
          tabId: tabInfo?.id ?? requestedTabId,
          expectedOrigin: tabInfo !== undefined ? originOfBrowserUrl(tabInfo.url) : null,
          allowPersistent: unknownTab || isPersistentNonLocal || isUpload,
          readOnly: isReadOnlyAct,
        });
      }
      return {
        kind: "meta",
        readOnly: isReadOnlyAct,
        ...(isUpload && uploadFiles.length > 0 ? { paths: uploadFiles } : {}),
        ...(isUpload
          ? {
              forceAsk: true,
              forceAskReason: `Uploading local file(s) [${uploadListPreview}] to browser page${tabInfo ? ` "${tabInfo.url}"` : ""} requires manual approval.`,
            }
          : isPersistentNonLocal
            ? {
                forceAsk: true,
                forceAskReason: `Interacting (${kind}) with persistent non-local page "${tabInfo.url}" requires confirmation.`,
              }
            : unknownTab
              ? {
                  forceAsk: true,
                  forceAskReason: `Interacting (${kind}) with browser page requires confirmation because target tab state is unknown.`,
                }
              : {}),
        summary:
          isUpload && uploadFiles.length > 0
            ? `Browser upload (${uploadFiles.length}): ${uploadListPreview.slice(0, 180)}`
            : `Browser ${kind}${target ? ` ${target}` : ""}`,
      };
    },
    execute: async (rawArgs, execCtx) => {
      const parsed = actToolSchema.safeParse(rawArgs);
      if (!parsed.success) return toolErr(`Invalid browser_act arguments: ${parsed.error.message}`);
      const expectation = lastActExpectation.get(execCtx.sessionId);
      lastActExpectation.delete(execCtx.sessionId);
      try {
        let validatedUploadFiles: string[] | undefined;
        if (parsed.data.kind === "upload") {
          const rawFiles = parsed.data.files ?? [];
          if (rawFiles.length === 0) {
            return toolErr("browser_act upload requires a non-empty files array.");
          }
          validatedUploadFiles = [];
          for (const rawFile of rawFiles) {
            const validated = ctx.tools.validatePath(rawFile, execCtx.cwd);
            if (!validated.ok) {
              return toolErr(`Blocked browser upload path "${rawFile}": ${validated.message}`);
            }
            if (!ctx.tools.isWithinRoot(validated.realPath, execCtx.workspaceRoot)) {
              return toolErr(
                `Blocked browser upload path "${rawFile}": file must be inside the current workspace (${execCtx.workspaceRoot}).`,
              );
            }
            const prot = ctx.tools.classifyProtectedPath(validated.lexicalPath, validated.realPath, {
              workspaceRoot: execCtx.workspaceRoot,
              sokamiDataRoot: execCtx.sokamiDataRoot,
            });
            if (prot.protected) {
              return toolErr(
                `Blocked browser upload of protected path "${rawFile}": ${prot.reason ?? "sensitive file"}`,
              );
            }
            validatedUploadFiles.push(validated.realPath);
          }
        }
        const rpcTimeout = Math.max(parsed.data.timeoutMs ?? 10_000, parsed.data.waitMs ?? 1_000) + 5_000;
        const isReadOnlyAct =
          parsed.data.kind === "wait" ||
          parsed.data.kind === "scroll" ||
          parsed.data.kind === "hover" ||
          parsed.data.kind === "downloads";
        const resolvedTabId = parsed.data.tabId ?? expectation?.tabId ?? undefined;
        let mappedX = parsed.data.x;
        let mappedY = parsed.data.y;
        if (
          mappedX !== undefined &&
          mappedY !== undefined &&
          parsed.data.ref === undefined &&
          parsed.data.selector === undefined
        ) {
          const shotTabId = resolvedTabId ?? sessionTabHints.get(execCtx.sessionId) ?? latestActiveTabId ?? undefined;
          const geom = shotTabId !== undefined ? lastViewportShot.get(`${execCtx.sessionId}:${shotTabId}`) : undefined;
          if (geom !== undefined && (geom.scaledW !== geom.cssW || geom.scaledH !== geom.cssH)) {
            mappedX = Math.round((mappedX * geom.cssW) / geom.scaledW);
            mappedY = Math.round((mappedY * geom.cssH) / geom.scaledH);
          }
        }
        const res = await callPlatform<Record<string, unknown>>(
          "act",
          {
            ...parsed.data,
            ...(mappedX !== undefined ? { x: mappedX } : {}),
            ...(mappedY !== undefined ? { y: mappedY } : {}),
            ...(validatedUploadFiles !== undefined ? { files: validatedUploadFiles } : {}),
            ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
            ...(!isReadOnlyAct && expectation !== undefined && expectation.expectedOrigin !== null
              ? {
                  expectedOrigin: expectation.expectedOrigin,
                  approvedPersistent: expectation.allowPersistent,
                }
              : {}),
            sessionId: execCtx.sessionId,
          },
          rpcTimeout,
          execCtx.signal,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          isError: false,
        };
      } catch (error) {
        return toolErr(`browser_act failed: ${mapBrowserError(error).message}`, execCtx.signal.aborted);
      }
    },
  };

  const browserEvalTool: ToolDefinition = {
    name: "browser_eval",
    description:
      "Evaluate a bounded JavaScript expression or statement block inside the active isolated built-in browser page (`args` array is available inside the snippet). Requires manual user approval because it executes arbitrary page script.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["expression"],
      properties: {
        tabId: { type: "string", description: "Target tab ID (defaults to active tab)." },
        expression: { type: "string", description: "JavaScript expression or async function body." },
        args: { type: "array", description: "Optional JSON-serializable arguments exposed as `args`." },
        timeoutMs: { type: "number", description: "Timeout in ms (500..10000, default 5000)." },
      },
    },
    category: "execute",
    concurrency: "exclusive",
    describeTarget: (args) => {
      const fullExpr = typeof args.expression === "string" ? args.expression.trim() : "";
      // P1-1: NEVER silently truncate executable JS expression or arguments in the approval dialog!
      let argsSummary = "";
      if (Array.isArray(args.args) && args.args.length > 0) {
        let serialized: string;
        try {
          serialized = JSON.stringify(args.args);
        } catch {
          serialized = "[unserializable args]";
        }
        argsSummary = `\n// args (${args.args.length}): ${serialized}`;
      }
      const fullPayload = `${fullExpr}${argsSummary}`;
      const preview = fullExpr.replace(/\s+/gu, " ").slice(0, 120);
      return {
        kind: "meta",
        command: fullPayload,
        forceAsk: true,
        forceAskReason: "Executing arbitrary JavaScript in the built-in browser page requires manual approval.",
        summary: `Browser eval (${fullExpr.length} chars): ${preview}`,
      };
    },
    execute: async (rawArgs, execCtx) => {
      const parsed = evalToolSchema.safeParse(rawArgs);
      if (!parsed.success) return toolErr(`Invalid browser_eval arguments: ${parsed.error.message}`);
      try {
        const res = await callPlatform<{
          tabId: string;
          url: string;
          kind: string;
          result: string;
          truncated: boolean;
        }>(
          "eval",
          { ...parsed.data, sessionId: execCtx.sessionId },
          (parsed.data.timeoutMs ?? 5_000) + 5_000,
          execCtx.signal,
        );
        const header = `Tab: ${res.tabId} (${res.url}) | type: ${res.kind}${res.truncated ? " [truncated at 32 KiB]" : ""}`;
        return {
          content: [{ type: "text", text: `${header}\n${res.result}` }],
          isError: false,
        };
      } catch (error) {
        return toolErr(`browser_eval failed: ${mapBrowserError(error).message}`, execCtx.signal.aborted);
      }
    },
  };

  const browserDiagnosticsTool: ToolDefinition = {
    name: "browser_diagnostics",
    description:
      "Read (and optionally clear) per-navigation console logs (cumulative level filter), network errors, full redacted network requests, Chromium Audits issues, pending JS dialogs, downloads, or inspect a single request's redacted headers & body via requestId.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        tabId: { type: "string", description: "Target tab ID (defaults to active tab)." },
        level: {
          type: "string",
          enum: ["error", "warning", "info", "debug"],
          description: "Cumulative console severity threshold (e.g. 'warning' includes errors + warnings).",
        },
        navigationIndex: {
          type: "number",
          description: "0 = current navigation (default), 1..2 = previous saved navigations.",
        },
        includeRequests: { type: "boolean", description: "Include recorded network requests with reqId." },
        includeAudits: { type: "boolean", description: "Include Chromium Audits issues." },
        requestId: {
          type: "number",
          description: "Inspect one request's redacted request/response headers and bounded UTF-8 body.",
        },
        clear: { type: "boolean", description: "Clear recorded buffers after reading (default false)." },
      },
    },
    category: "write",
    concurrency: "exclusive",
    describeTarget: (args) => ({
      kind: "meta",
      readOnly: args.clear !== true,
      summary: `Read browser diagnostics${args.clear === true ? " (and clear)" : ""}`,
    }),
    execute: async (rawArgs, execCtx) => {
      const parsed = diagnosticsToolSchema.safeParse(rawArgs);
      if (!parsed.success) return toolErr(`Invalid browser_diagnostics arguments: ${parsed.error.message}`);
      try {
        const diag = await callPlatform<BrowserDiagnosticsResult>(
          "diagnostics",
          { ...parsed.data, sessionId: execCtx.sessionId },
          undefined,
          execCtx.signal,
        );
        return {
          content: [{ type: "text", text: formatDiagnosticsText(diag) }],
          isError: false,
          details: {
            tabId: diag.tabId,
            ...(diag.requestDetail !== undefined
              ? {
                  requestId: diag.requestDetail.reqId,
                  statusCode: diag.requestDetail.statusCode,
                }
              : {}),
            ...(diag.summary !== undefined
              ? {
                  consoleErrors: diag.summary.consoleErrors,
                  consoleWarnings: diag.summary.consoleWarnings,
                  networkErrors: diag.summary.networkErrors,
                  pageErrors: diag.summary.pageErrors,
                }
              : {}),
          },
        };
      } catch (error) {
        return toolErr(`browser_diagnostics failed: ${mapBrowserError(error).message}`, execCtx.signal.aborted);
      }
    },
  };

  const browserScreenshotTool: ToolDefinition = {
    name: "browser_screenshot",
    description:
      "Capture a screenshot of the built-in browser tab via CDP Page.captureScreenshot (works even when the browser panel is hidden/offscreen). Supports fullPage, element clipping (ref/selector), and Set-of-Marks numbered overlay badges (annotate: true).",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        tabId: { type: "string", description: "Target tab ID (defaults to active tab)." },
        format: { type: "string", enum: ["png", "jpeg"], description: "Image format (default 'png')." },
        quality: { type: "number", description: "JPEG quality 20..100 (default 85)." },
        fullPage: {
          type: "boolean",
          description: "Capture full scrollable page (auto-clamped to 16384px texture cap).",
        },
        ref: { type: "string", description: "Optional element @eN ref to clip screenshot to." },
        selector: { type: "string", description: "Optional CSS selector to clip screenshot to." },
        annotate: {
          type: "boolean",
          description: "Overlay Set-of-Marks numbered boxes on interactive refs and return the legend.",
        },
      },
    },
    category: "read",
    concurrency: "shared",
    describeTarget: () => ({ kind: "meta", summary: "Capture browser screenshot" }),
    execute: async (rawArgs, execCtx) => {
      const parsed = screenshotToolSchema.safeParse(rawArgs);
      if (!parsed.success) return toolErr(`Invalid browser_screenshot arguments: ${parsed.error.message}`);
      try {
        const shot = await callPlatform<BrowserScreenshotResult>(
          "screenshot",
          { ...parsed.data, sessionId: execCtx.sessionId },
          parsed.data.fullPage ? 15_000 : 10_000,
          execCtx.signal,
        );
        if (execCtx.signal.aborted) {
          return toolErr("browser_screenshot was interrupted.", true);
        }
        const rawBytes = Buffer.from(shot.dataBase64, "base64");
        const ext = shot.mimeType === "image/jpeg" ? "jpg" : "png";
        const filename = `browser-${shot.tabId}.${ext}`;
        const cachedNote = shot.cached ? ", cached pre-occlusion frame" : "";
        const legend =
          shot.annotations && shot.annotations.length > 0
            ? `\nAnnotations (${shot.annotations.length}):\n${shot.annotations
                .map((a) => `  #${a.number} ${a.ref} [${a.role}] ${JSON.stringify(a.name)}`)
                .join("\n")}`
            : "";
        const resSvc = resources;

        const isViewportShot =
          parsed.data.fullPage !== true && parsed.data.ref === undefined && parsed.data.selector === undefined;
        const shotDpr =
          typeof shot.devicePixelRatio === "number" &&
          Number.isFinite(shot.devicePixelRatio) &&
          shot.devicePixelRatio >= 1
            ? shot.devicePixelRatio
            : 1;
        const shotCssW =
          typeof shot.viewportCssWidth === "number" && shot.viewportCssWidth > 0
            ? shot.viewportCssWidth
            : shot.width > 0
              ? shot.width / shotDpr
              : 0;
        const shotCssH =
          typeof shot.viewportCssHeight === "number" && shot.viewportCssHeight > 0
            ? shot.viewportCssHeight
            : shot.height > 0
              ? shot.height / shotDpr
              : 0;
        sessionTabHints.set(execCtx.sessionId, shot.tabId);

        if (resSvc !== undefined) {
          const saved = await resSvc.createFromBuffer({
            data: rawBytes,
            kind: "image",
            mimeType: shot.mimeType,
            filename,
            sessionId: execCtx.sessionId,
          });
          if (execCtx.signal.aborted) {
            await resSvc.delete(saved.id).catch(() => {});
            return toolErr("browser_screenshot was interrupted.", true);
          }
          if (!execCtx.modelSupportsImages) {
            return {
              content: [
                {
                  type: "text",
                  text: `Captured screenshot of ${shot.url} (${shot.width}x${shot.height}, ${shot.mimeType}${cachedNote}), saved as resource ${saved.id}. The current model does not accept image inputs.${legend}`,
                },
              ],
              isError: false,
              resourceIds: [saved.id],
              details: {
                tabId: shot.tabId,
                url: shot.url,
                width: shot.width,
                height: shot.height,
                mimeType: shot.mimeType,
                cached: shot.cached,
                resourceId: saved.id,
              },
            };
          }
          let variant: Awaited<ReturnType<typeof resSvc.ensureImageVariant>>;
          try {
            variant = await resSvc.ensureImageVariant(saved.id, {
              maxDimension: MODEL_IMAGE_MAX_DIMENSION,
              maxBytes: MODEL_IMAGE_MAX_BYTES,
            });
          } catch (variantErr) {
            await resSvc.delete(saved.id).catch(() => {});
            throw variantErr;
          }
          if (isViewportShot) {
            rememberViewportShot(execCtx.sessionId, {
              tabId: shot.tabId,
              url: shot.url,
              origW: shot.width,
              origH: shot.height,
              scaledW: variant.width,
              scaledH: variant.height,
              dpr: shotDpr,
              cssW: shotCssW,
              cssH: shotCssH,
            });
          }
          const cssNote =
            isViewportShot &&
            shotCssW > 0 &&
            shotCssH > 0 &&
            (variant.width !== shotCssW || variant.height !== shotCssH)
              ? `, viewport ${Math.round(shotCssW)}x${Math.round(shotCssH)} CSS px @${shotDpr}x DPR (bare image coordinates auto-map to CSS viewport)`
              : "";
          const parts: ModelContentPart[] = [
            {
              type: "text",
              text: `Browser screenshot of ${shot.url} (${variant.width}x${variant.height}, ${variant.mimeType}${variant.resized ? ", resized for model" : ""}${cssNote}${cachedNote}, resource ${saved.id}).${legend}`,
            },
            {
              type: "image",
              mimeType: variant.mimeType,
              data: Buffer.from(variant.buffer).toString("base64"),
            },
          ];
          return {
            content: parts,
            isError: false,
            resourceIds: [saved.id],
            details: {
              tabId: shot.tabId,
              url: shot.url,
              isImage: true,
              width: variant.width,
              height: variant.height,
              originalWidth: shot.width,
              originalHeight: shot.height,
              ...(isViewportShot && shotCssW > 0 && shotCssH > 0
                ? {
                    viewportCssWidth: Math.round(shotCssW),
                    viewportCssHeight: Math.round(shotCssH),
                    devicePixelRatio: shotDpr,
                  }
                : {}),
              mimeType: variant.mimeType,
              cached: shot.cached,
              resourceId: saved.id,
            },
          };
        }

        if (isViewportShot) {
          rememberViewportShot(execCtx.sessionId, {
            tabId: shot.tabId,
            url: shot.url,
            origW: shot.width,
            origH: shot.height,
            scaledW: shot.width,
            scaledH: shot.height,
            dpr: shotDpr,
            cssW: shotCssW,
            cssH: shotCssH,
          });
        }

        const withinBudget = rawBytes.byteLength <= MODEL_IMAGE_MAX_BYTES;
        const parts: ModelContentPart[] = [
          {
            type: "text",
            text: `Browser screenshot of ${shot.url} (${shot.width}x${shot.height}, ${shot.mimeType}${cachedNote}${execCtx.modelSupportsImages && !withinBudget ? ", omitted inline image because resources service is inactive and image exceeds 4 MiB" : ""}).`,
          },
        ];
        if (execCtx.modelSupportsImages && withinBudget) {
          parts.push({ type: "image", mimeType: shot.mimeType, data: shot.dataBase64 });
        }
        return {
          content: parts,
          isError: false,
          details: {
            tabId: shot.tabId,
            url: shot.url,
            isImage: execCtx.modelSupportsImages && withinBudget,
            mimeType: shot.mimeType,
            width: shot.width,
            height: shot.height,
            cached: shot.cached,
          },
        };
      } catch (error) {
        return toolErr(`browser_screenshot failed: ${mapBrowserError(error).message}`, execCtx.signal.aborted);
      }
    },
  };

  const allTools: readonly ToolDefinition[] = [
    browserTabsTool,
    browserNavigateTool,
    browserSnapshotTool,
    browserActTool,
    browserEvalTool,
    browserDiagnosticsTool,
    browserScreenshotTool,
  ];

  ctx.tools.registerDynamicProvider(() => {
    // P2-5: Hide built-in browser tools in headless daemon mode where no Electron browser exists.
    if (ctx.platform.supportsBrowser === false) return [];
    const enabled = ctx.settings.get(BrowserSettingsKey.enabled) !== false;
    return enabled ? allTools : [];
  });
}
