// The page's own origin, the sokami:// file handler (renderer + compiled external plugins), and navigation/permission rules.

import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import type { App, Protocol, Session } from "electron";
import {
  isAllowedBrowserRequest,
  isIpLiteralHost,
  isPrivateOrLocalHostname,
  isPrivateOrLocalIp,
  isPureDirectProxyResult,
  validateBrowserUrl,
} from "./browser-url.ts";
import { isFullAbsolutePath } from "./data-root.ts";

/** An origin as the main process compares it: Node's `URL` reports the origin of custom schemes as "null". */
export interface PageOrigin {
  readonly protocol: string;
  readonly host: string;
}

/** The scheme the packaged page is served from. */
export const APP_SCHEME = "sokami";

/** Isolated custom protocol for HTML/SVG Artifact iframes so HTTP CSP headers govern them without parent CSP inheritance. */
export const ARTIFACT_SCHEME = "sokami-artifact";
const ARTIFACT_HOST = "sandbox";
const ARTIFACT_ID_RE = /^\/([0-9a-f]{32})\.html$/;
const MAX_STAGED_ARTIFACTS = 64;
const MAX_SINGLE_ARTIFACT_BYTES = 4 * 1024 * 1024;
const MAX_STAGED_TOTAL_BYTES = 32 * 1024 * 1024;

const ARTIFACT_CSP_SVG =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'; child-src 'none'; sandbox";
const ARTIFACT_CSP_HTML_OFFLINE =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'; child-src 'none'; sandbox allow-scripts allow-forms";
const ARTIFACT_CSP_HTML_EXTERNAL =
  "default-src https: data: blob: 'unsafe-inline'; script-src https: 'unsafe-inline'; style-src https: 'unsafe-inline'; img-src https: data: blob:; font-src https: data:; media-src https: data: blob:; connect-src https:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'; child-src 'none'; sandbox allow-scripts allow-forms";

const EXTERNAL_DNS_CACHE_TTL_MS = 15_000;
const EXTERNAL_DNS_TIMEOUT_MS = 3_000;

export interface ArtifactStageStore {
  stage(input: { readonly html: string; readonly kind: "html" | "svg"; readonly allowExternal?: boolean }): string;
  release(url: string): boolean;
  serve(request: { method: string; url: string }): Response;
}

/** Bounded in-memory true-LRU store (count + 32 MiB byte cap) serving sandboxed artifacts with HTTP CSP headers. */
export function createArtifactStageStore(limits?: {
  readonly maxEntries?: number;
  readonly maxSingleBytes?: number;
  readonly maxTotalBytes?: number;
}): ArtifactStageStore {
  const maxEntries = limits?.maxEntries ?? MAX_STAGED_ARTIFACTS;
  const maxSingleBytes = limits?.maxSingleBytes ?? MAX_SINGLE_ARTIFACT_BYTES;
  const maxTotalBytes = limits?.maxTotalBytes ?? MAX_STAGED_TOTAL_BYTES;
  const entries = new Map<string, { readonly html: string; readonly csp: string; readonly bytes: number }>();
  let totalBytes = 0;

  const deleteById = (id: string): boolean => {
    const existing = entries.get(id);
    if (existing === undefined) return false;
    entries.delete(id);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
    return true;
  };

  return {
    stage({ html, kind, allowExternal }) {
      const bytes = Buffer.byteLength(html, "utf8");
      if (bytes > maxSingleBytes) {
        throw new Error(`Artifact exceeds maximum stage size (${maxSingleBytes} bytes)`);
      }
      const id = randomBytes(16).toString("hex");
      const csp =
        kind === "svg"
          ? ARTIFACT_CSP_SVG
          : allowExternal === true
            ? ARTIFACT_CSP_HTML_EXTERNAL
            : ARTIFACT_CSP_HTML_OFFLINE;
      while (entries.size >= maxEntries || (entries.size > 0 && totalBytes + bytes > maxTotalBytes)) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        deleteById(oldest);
      }
      entries.set(id, { html, csp, bytes });
      totalBytes += bytes;
      return `${ARTIFACT_SCHEME}://${ARTIFACT_HOST}/${id}.html`;
    },
    release(url) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return false;
      }
      if (parsed.protocol !== `${ARTIFACT_SCHEME}:` || parsed.host !== ARTIFACT_HOST) return false;
      const match = ARTIFACT_ID_RE.exec(parsed.pathname);
      if (match === null) return false;
      return deleteById(match[1] as string);
    },
    serve(request) {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
      let parsed: URL;
      try {
        parsed = new URL(request.url);
      } catch {
        return new Response(null, { status: 403 });
      }
      if (parsed.protocol !== `${ARTIFACT_SCHEME}:` || parsed.host !== ARTIFACT_HOST) {
        return new Response(null, { status: 403 });
      }
      const match = ARTIFACT_ID_RE.exec(parsed.pathname);
      if (match === null) return new Response(null, { status: 404 });
      const id = match[1] as string;
      const entry = entries.get(id);
      if (entry === undefined) return new Response(null, { status: 404 });
      // True LRU refresh: move accessed entry to the most-recently-used tail.
      entries.delete(id);
      entries.set(id, entry);
      const headers = new Headers({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": entry.csp,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      return new Response(request.method === "HEAD" ? null : entry.html, { status: 200, headers });
    },
  };
}

/** The origin of the packaged page. */
export const APP_ORIGIN: PageOrigin = { protocol: `${APP_SCHEME}:`, host: "app" };

/** The address of the packaged page. */
export const APP_URL = `${APP_SCHEME}://app/index.html`;

const PLUGIN_ID_RE = /^(?!.*--)[a-z][a-z0-9-]{2,31}$/;
const PLUGIN_REV_RE = /^rev-(\d+)$/;

/** Strict filename allowlist under `.compiled/<id>/rev-<N>/` — never expose `host.mjs` to the renderer. */
const COMPILED_DESKTOP_FILES: Readonly<Record<string, string>> = {
  "desktop.mjs": "text/javascript; charset=utf-8",
  "desktop.css": "text/css; charset=utf-8",
};

const ASSET_MIME: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/** Turns the dev server address into an origin. */
export function originOf(url: string): PageOrigin {
  const parsed = new URL(url);
  return { protocol: parsed.protocol, host: parsed.host };
}

/** Whether `url` belongs to one of the page's own origins. The one function navigation, permissions and IPC all use. */
export function isOwnOrigin(url: string, origins: readonly PageOrigin[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return origins.some((origin) => origin.protocol === parsed.protocol && origin.host === parsed.host);
}

/** Whether a top-level navigation target is allowed. Plugin subpaths (e.g. `.svg`) are never navigable documents. */
export function isAllowedNavigation(url: string, origins: readonly PageOrigin[]): boolean {
  if (!isOwnOrigin(url, origins)) return false;
  try {
    const parsed = new URL(url);
    return !parsed.pathname.startsWith("/plugins/");
  } catch {
    return false;
  }
}

/** Where a sokami:// request leads: a file inside the renderer or plugin output, or the status to answer with. */
export type AssetResolution =
  | { status: 200; path: string; contentType?: string; pluginAsset?: true; sandbox?: true }
  | { status: 403 }
  | { status: 404 };

function isWithinRealDir(target: string, root: string): boolean {
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normTarget = process.platform === "win32" ? target.toLowerCase() : target;
  const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
  return normTarget.startsWith(prefix);
}

function resolveContainedFile(
  baseDir: string,
  relSegments: readonly string[],
  mimeTable: Readonly<Record<string, string>>,
  options?: { readonly parentRoot?: string; readonly sandbox?: true },
): AssetResolution {
  if (relSegments.length === 0) return { status: 404 };
  for (const seg of relSegments) {
    if (seg === "" || seg === "." || seg === ".." || seg.includes("\\") || seg.includes("/") || seg.includes("\0")) {
      return { status: 403 };
    }
  }
  let baseReal: string;
  try {
    baseReal = realpathSync.native(resolve(baseDir));
  } catch {
    return { status: 404 };
  }
  if (options?.parentRoot !== undefined) {
    let parentReal: string;
    try {
      parentReal = realpathSync.native(resolve(options.parentRoot));
    } catch {
      return { status: 404 };
    }
    if (!isWithinRealDir(baseReal, parentReal)) return { status: 403 };
  }
  const candidate = resolve(baseReal, ...relSegments);
  if (!isWithinRealDir(candidate, baseReal)) return { status: 403 };

  let targetReal: string;
  try {
    targetReal = realpathSync.native(candidate);
  } catch {
    return { status: 404 };
  }
  if (!isWithinRealDir(targetReal, baseReal)) return { status: 403 };
  try {
    if (!statSync(targetReal).isFile()) return { status: 404 };
  } catch {
    return { status: 404 };
  }
  const ext = extname(targetReal).toLowerCase();
  const contentType = mimeTable[ext];
  if (contentType === undefined) return { status: 403 };
  const sandbox = options?.sandbox === true || ext === ".svg";
  return { status: 200, path: targetReal, contentType, pluginAsset: true, ...(sandbox ? { sandbox: true } : {}) };
}

interface PluginRouteEntry {
  readonly candidateRev?: number;
  readonly assetsRoot?: string;
  readonly activeRev?: number;
}

function readPluginRoute(pluginsDir: string, pluginId: string): PluginRouteEntry | undefined {
  const routesPath = join(pluginsDir, ".compiled", "routes.json");
  try {
    const parsed = JSON.parse(readFileSync(routesPath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || !Object.hasOwn(parsed, pluginId)) return undefined;
    const entry = (parsed as Record<string, unknown>)[pluginId];
    if (typeof entry !== "object" || entry === null) return undefined;
    const rawRoot = (entry as { assetsRoot?: unknown }).assetsRoot;
    const rawRev = (entry as { activeRev?: unknown }).activeRev;
    const candidate = (entry as { candidateRev?: unknown }).candidateRev;
    const assetsRoot = typeof rawRoot === "string" && isFullAbsolutePath(rawRoot) ? rawRoot : undefined;
    const activeRev = typeof rawRev === "number" && Number.isInteger(rawRev) && rawRev >= 0 ? rawRev : undefined;
    return {
      ...(assetsRoot !== undefined ? { assetsRoot } : {}),
      ...(activeRev !== undefined ? { activeRev } : {}),
      ...(typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0
        ? { candidateRev: candidate }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Resolves a `sokami://app/plugins/...` request against either:
 * - `<pluginsDir>/.compiled/<id>/rev-<N>/{desktop.mjs,desktop.css}` (never `host.mjs`, verified within `.compiled` and active `routes.json` rev when recorded), or
 * - `<routes[id].assetsRoot>/<relPath>` (static plugin assets only; JS/HTML forbidden; served with sandboxed CSP).
 */
export function resolvePluginAsset(pluginsDir: string, requestUrl: string): AssetResolution {
  let pathname: string;
  try {
    const parsed = new URL(requestUrl);
    if (parsed.protocol !== APP_ORIGIN.protocol || parsed.host !== APP_ORIGIN.host) return { status: 403 };
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { status: 403 };
  }
  if (pathname.includes("\0") || pathname.includes("\\")) return { status: 403 };
  if (!pathname.startsWith("/plugins/")) return { status: 404 };

  const parts = pathname.slice("/plugins/".length).split("/");
  const pluginId = parts[0];
  const bucket = parts[1];
  const rest = parts.slice(2);
  if (pluginId === undefined || !PLUGIN_ID_RE.test(pluginId) || bucket === undefined) {
    return { status: 403 };
  }
  const revMatch = PLUGIN_REV_RE.exec(bucket);
  if (revMatch !== null) {
    const requestedRev = Number(revMatch[1]);
    if (rest.length !== 1) return { status: 403 };
    const filename = rest[0];
    if (filename === undefined || !Object.hasOwn(COMPILED_DESKTOP_FILES, filename)) {
      return { status: 403 };
    }
    const route = readPluginRoute(pluginsDir, pluginId);
    if (route === undefined || (route.activeRev !== requestedRev && route.candidateRev !== requestedRev)) {
      return { status: 404 };
    }
    const compiledRoot = join(pluginsDir, ".compiled");
    return resolveContainedFile(
      join(compiledRoot, pluginId, bucket),
      rest,
      {
        ".mjs": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
      },
      { parentRoot: compiledRoot },
    );
  }
  if (bucket === "assets") {
    const route = readPluginRoute(pluginsDir, pluginId);
    if (route?.assetsRoot === undefined) return { status: 404 };
    return resolveContainedFile(route.assetsRoot, rest, ASSET_MIME, { sandbox: true });
  }
  return { status: 403 };
}

/** Resolves a request URL against the renderer output directory; nothing outside that directory is ever served. */
export function resolveAsset(root: string, requestUrl: string): AssetResolution {
  let pathname: string;
  try {
    const parsed = new URL(requestUrl);
    if (parsed.protocol !== APP_ORIGIN.protocol || parsed.host !== APP_ORIGIN.host) return { status: 403 };
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { status: 403 };
  }
  if (pathname.includes("\0") || pathname.includes("\\")) return { status: 403 };
  const base = resolve(root);
  const target = resolve(join(base, pathname));
  if (target !== base && !target.startsWith(base + sep)) return { status: 403 };
  try {
    if (!statSync(target).isFile()) return { status: 404 };
  } catch {
    return { status: 404 };
  }
  return { status: 200, path: target };
}

export interface ServeAssetOptions {
  /** `<root>/plugins` directory used to serve `/plugins/<id>/...` requests. */
  readonly pluginsDir?: string;
  /** Unpackaged Vite dev origin (e.g. `http://localhost:5173`) allowed via CORS on `/plugins/...` only. */
  readonly devOrigin?: string;
  /** Returns `true` when external plugins are currently disabled (Safe Mode). */
  readonly isSafeMode?: () => boolean;
}

/** Answers one sokami:// request. `fetchFile` reads a file as a response with its content type. */
export async function serveAsset(
  root: string,
  request: { method: string; url: string },
  fetchFile: (path: string) => Promise<Response>,
  options: ServeAssetOptions = {},
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
  let pathname = "";
  try {
    const parsed = new URL(request.url);
    if (parsed.protocol !== APP_ORIGIN.protocol || parsed.host !== APP_ORIGIN.host) {
      return new Response(null, { status: 403 });
    }
    pathname = parsed.pathname;
  } catch {
    return new Response(null, { status: 403 });
  }

  const isPluginPath = options.pluginsDir !== undefined && pathname.startsWith("/plugins/");
  if (isPluginPath && options.isSafeMode?.() === true) {
    return new Response(null, { status: 403 });
  }
  const resolved = isPluginPath
    ? resolvePluginAsset(options.pluginsDir as string, request.url)
    : resolveAsset(root, request.url);
  if (resolved.status !== 200) return new Response(null, { status: resolved.status });

  const response = await fetchFile(resolved.path);
  if (!resolved.pluginAsset) {
    const appHeaders = new Headers(response.headers);
    appHeaders.set("X-Content-Type-Options", "nosniff");
    if (request.method === "HEAD") {
      void response.body?.cancel();
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: appHeaders,
      });
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: appHeaders,
    });
  }

  const headers = new Headers(response.headers);
  if (resolved.contentType !== undefined) headers.set("Content-Type", resolved.contentType);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", "no-store");
  if (resolved.sandbox === true) {
    headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  }
  if (options.devOrigin !== undefined && options.devOrigin !== "null") {
    headers.set("Access-Control-Allow-Origin", options.devOrigin);
    headers.set("Vary", "Origin");
  }
  if (request.method === "HEAD") {
    void response.body?.cancel();
    return new Response(null, { status: response.status, statusText: response.statusText, headers });
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** The only permission ever granted: the copy button's clipboard write, for the main frame of the page itself. */
export function allowPermission(
  permission: string,
  url: string | undefined,
  isMainFrame: boolean,
  origins: readonly PageOrigin[],
): boolean {
  return permission === "clipboard-sanitized-write" && isMainFrame && url !== undefined && isOwnOrigin(url, origins);
}

/** Registers app & artifact schemes before the app is ready. */
export function registerAppScheme(protocol: Protocol): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
    },
    {
      scheme: ARTIFACT_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false },
    },
  ]);
}

export interface SecurityOptions {
  app: App;
  protocol: Protocol;
  session: Session;
  /** The renderer output directory. */
  rendererRoot: string;
  /** Optional in-memory store for `sokami-artifact://` sandboxed preview iframes. */
  artifacts?: ArtifactStageStore;
  /** External plugins directory (`<root>/plugins`). */
  pluginsDir?: string;
  /** Dev server origin when unpackaged (`http://localhost:<port>`). */
  devOrigin?: string;
  /** Returns `true` when external plugins are disabled (Safe Mode). */
  isSafeMode?: () => boolean;
  /** Returns `true` for isolated built-in browser partitions that manage their own navigation/popup containment. */
  isIsolatedBrowserSession?: (target: Session) => boolean;
  origins: readonly PageOrigin[];
  fetchFile(path: string): Promise<Response>;
}

/** Installs the file handler, both permission handlers, and the per-webContents navigation rules. */
export function installSecurity(options: SecurityOptions): void {
  const { app, protocol, session, rendererRoot, pluginsDir, devOrigin, isSafeMode, origins, fetchFile } = options;
  const serveOptions: ServeAssetOptions = {
    ...(pluginsDir !== undefined ? { pluginsDir } : {}),
    ...(devOrigin !== undefined ? { devOrigin } : {}),
    ...(isSafeMode !== undefined ? { isSafeMode } : {}),
  };

  protocol.handle(APP_SCHEME, (request) => serveAsset(rendererRoot, request, fetchFile, serveOptions));
  if (options.artifacts !== undefined) {
    const artifactStore = options.artifacts;
    protocol.handle(ARTIFACT_SCHEME, (request) => artifactStore.serve(request));
  }

  // Both are required: without them Electron grants every permission request.
  session.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    callback(allowPermission(permission, details.requestingUrl, details.isMainFrame, origins));
  });
  session.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) =>
    allowPermission(permission, details.requestingUrl ?? requestingOrigin, details.isMainFrame, origins),
  );
  session.on("will-download", (event, item) => {
    event.preventDefault();
    item.cancel();
  });
  // P1-5: Explicitly deny media capture, USB/HID/serial/Bluetooth device pickers, HTTP auth & client certs on defaultSession.
  const maybeSession = session as unknown as {
    setDisplayMediaRequestHandler?: (h: (_req: unknown, cb: (streams: Record<string, never>) => void) => void) => void;
    setDevicePermissionHandler?: (h: () => boolean) => void;
    setBluetoothPairingHandler?: (h: (_details: unknown, cb: (resp: { confirmed: boolean }) => void) => void) => void;
    resolveProxy?: (url: string) => Promise<string>;
    on?: (event: string, listener: (...args: unknown[]) => void) => void;
    webRequest?: Session["webRequest"];
  };
  maybeSession.setDisplayMediaRequestHandler?.((_req, callback) => callback({}));
  maybeSession.setDevicePermissionHandler?.(() => false);
  maybeSession.setBluetoothPairingHandler?.((_details, callback) => callback({ confirmed: false }));
  const cancelPickerEvent = (event: unknown, _details?: unknown, callback?: unknown): void => {
    (event as { preventDefault(): void }).preventDefault();
    if (typeof callback === "function") {
      try {
        (callback as (id?: string) => void)("");
      } catch {
        // Ignore already-settled picker callback.
      }
    }
  };
  maybeSession.on?.("select-hid-device", cancelPickerEvent);
  maybeSession.on?.("select-usb-device", cancelPickerEvent);
  maybeSession.on?.("select-serial-port", cancelPickerEvent);
  (
    app as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => void) => void;
    }
  ).on?.("login", (event, _webContents, _request, _authInfo, callback) => {
    (event as { preventDefault(): void }).preventDefault();
    if (typeof callback === "function") (callback as () => void)();
  });
  (
    app as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => void) => void;
    }
  ).on?.("select-client-certificate", (event, _webContents, _url, _list, callback) => {
    (event as { preventDefault(): void }).preventDefault();
    if (typeof callback === "function") {
      try {
        (callback as () => void)();
      } catch {
        // Ignore already-settled certificate callback.
      }
    }
  });
  const devWsPrefixes: string[] = [];
  if (devOrigin !== undefined) {
    try {
      const parsedDev = new URL(devOrigin);
      devWsPrefixes.push(`ws://${parsedDev.host}`, `wss://${parsedDev.host}`);
    } catch {
      // Ignore malformed dev origin.
    }
  }
  const isInternalDefaultSessionUrl = (url: string): boolean => {
    if (
      url.startsWith(`${APP_SCHEME}://`) ||
      url.startsWith(`${ARTIFACT_SCHEME}://`) ||
      url.startsWith("data:") ||
      url.startsWith("blob:") ||
      url.startsWith("about:") ||
      url.startsWith("devtools://") ||
      url.startsWith("chrome-devtools://")
    ) {
      return true;
    }
    if (devOrigin !== undefined && (url.startsWith(`${devOrigin}/`) || url === devOrigin)) {
      return true;
    }
    return devWsPrefixes.some((prefix) => url === prefix || url.startsWith(`${prefix}/`));
  };

  // Fail-closed outbound SSRF & cookie isolation for ALL renderer-originated requests on `defaultSession`
  // (including `sokami-artifact://` `allowExternal` subframes, workers, and frames with null/empty referrer).
  if (maybeSession.webRequest !== undefined) {
    const MAX_DNS_CACHE_ENTRIES = 512;
    const dnsCache = new Map<string, { allowed: boolean; expiresAt: number }>();
    const setDnsCache = (key: string, entry: { allowed: boolean; expiresAt: number }): void => {
      if (dnsCache.has(key)) dnsCache.delete(key);
      else if (dnsCache.size >= MAX_DNS_CACHE_ENTRIES) {
        const oldest = dnsCache.keys().next().value;
        if (oldest !== undefined) dnsCache.delete(oldest);
      }
      dnsCache.set(key, entry);
    };
    const dnsInflight = new Map<string, Promise<boolean>>();
    const resolveExternalHostAllowed = (hostname: string): Promise<boolean> => {
      const key = hostname.toLowerCase().replace(/\.+$/u, "");
      const now = Date.now();
      const cached = dnsCache.get(key);
      if (cached !== undefined && cached.expiresAt > now) {
        dnsCache.delete(key);
        dnsCache.set(key, cached);
        return Promise.resolve(cached.allowed);
      }
      const existing = dnsInflight.get(key);
      if (existing !== undefined) return existing;
      const pending = (async (): Promise<boolean> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const addresses = await Promise.race([
            lookup(key, { all: true, verbatim: true }),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error("dns lookup timeout")), EXTERNAL_DNS_TIMEOUT_MS);
            }),
          ]);
          const allowed = addresses.length > 0 && addresses.every((entry) => !isPrivateOrLocalIp(entry.address));
          setDnsCache(key, { allowed, expiresAt: Date.now() + EXTERNAL_DNS_CACHE_TTL_MS });
          return allowed;
        } catch {
          setDnsCache(key, { allowed: false, expiresAt: Date.now() + 2_000 });
          return false;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          dnsInflight.delete(key);
        }
      })();
      dnsInflight.set(key, pending);
      return pending;
    };

    maybeSession.webRequest.onBeforeRequest((details, callback) => {
      const url = details.url;
      if (isInternalDefaultSessionUrl(url)) {
        callback({});
        return;
      }
      // Allow main-process `net.fetch` calls (e.g. updater) which have no associated renderer `webContentsId`.
      if (details.webContentsId === undefined) {
        callback({});
        return;
      }
      if (!url.startsWith("https://") || !isAllowedBrowserRequest(url, details.resourceType)) {
        callback({ cancel: true });
        return;
      }
      const check = validateBrowserUrl(url);
      if (!check.ok || isPrivateOrLocalHostname(check.parsed.hostname)) {
        callback({ cancel: true });
        return;
      }
      if (isIpLiteralHost(check.parsed.hostname)) {
        callback({});
        return;
      }
      const safeCallback = (resp: Electron.CallbackResponse): void => {
        try {
          callback(resp);
        } catch {
          // Ignore callback invocation after request cancellation/session teardown.
        }
      };
      void (async () => {
        if (maybeSession.resolveProxy !== undefined) {
          try {
            const proxy = await maybeSession.resolveProxy(url);
            if (!isPureDirectProxyResult(proxy)) {
              // Proxy handles outbound DNS routing; still reject explicit private/local/metadata literals above.
              safeCallback({});
              return;
            }
          } catch {
            // Fall through to local DNS pre-check if proxy resolution fails.
          }
        }
        const allowed = await resolveExternalHostAllowed(check.parsed.hostname);
        safeCallback(allowed ? {} : { cancel: true });
      })();
    });

    maybeSession.webRequest.onBeforeSendHeaders?.((details, callback) => {
      if (details.webContentsId === undefined || isInternalDefaultSessionUrl(details.url)) {
        callback({});
        return;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(details.requestHeaders)) {
        if (k.toLowerCase() === "cookie") continue;
        headers[k] = v;
      }
      callback({ requestHeaders: headers });
    });

    maybeSession.webRequest.onHeadersReceived?.((details, callback) => {
      if (
        details.webContentsId === undefined ||
        details.responseHeaders === undefined ||
        isInternalDefaultSessionUrl(details.url)
      ) {
        callback({});
        return;
      }
      const responseHeaders: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(details.responseHeaders)) {
        if (k.toLowerCase() === "set-cookie") continue;
        responseHeaders[k] = v;
      }
      callback({ responseHeaders });
    });
  }

  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("did-attach-webview", (_attachEvent, guestContents) => {
      try {
        guestContents.close();
      } catch {
        // Ignore already-destroyed guest webContents.
      }
    });
    // Default-deny new windows & Bluetooth device pickers everywhere.
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("select-bluetooth-device", (event, _devices, callback) => {
      event.preventDefault();
      try {
        callback("");
      } catch {
        // Ignore already-settled Bluetooth picker callback.
      }
    });

    if (options.isIsolatedBrowserSession?.(contents.session) === true) {
      // Baseline containment even for auxiliary Chromium guest WebContents (e.g. MimeHandlerView) in isolated sessions.
      contents.on("will-navigate", (event, url) => {
        if (!validateBrowserUrl(url).ok) event.preventDefault();
      });
      contents.on("will-frame-navigate", (event) => {
        if (event.url === "about:blank" || event.url === "about:srcdoc") return;
        if (!validateBrowserUrl(event.url).ok) event.preventDefault();
      });
      contents.on("will-redirect", (event, url) => {
        if (!validateBrowserUrl(url).ok) event.preventDefault();
      });
      return;
    }

    contents.on("will-navigate", (event, url) => {
      if (!isAllowedNavigation(url, origins)) event.preventDefault();
    });
    contents.on("will-redirect", (event, url) => {
      if (!isAllowedNavigation(url, origins)) event.preventDefault();
    });
    contents.on("will-frame-navigate", (event) => {
      if (event.isMainFrame) {
        if (!isAllowedNavigation(event.url, origins)) event.preventDefault();
        return;
      }
      // Block sandboxed artifact iframes from self-navigating (e.g. via location.href or <meta http-equiv="refresh">).
      const currentFrameUrl = event.frame?.url ?? "";
      if (currentFrameUrl.startsWith(`${ARTIFACT_SCHEME}://`)) {
        event.preventDefault();
        return;
      }
      if (
        event.url !== "about:blank" &&
        event.url !== "about:srcdoc" &&
        !event.url.startsWith(`${ARTIFACT_SCHEME}://${ARTIFACT_HOST}/`)
      ) {
        event.preventDefault();
      }
    });
  });
}
