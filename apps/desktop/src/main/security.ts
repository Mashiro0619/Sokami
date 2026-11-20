// The page's own origin, the sokami:// file handler, and the navigation, window-open and permission rules.

import { statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { App, Protocol, Session } from "electron";

/** An origin as the main process compares it: Node's `URL` reports the origin of custom schemes as "null". */
export interface PageOrigin {
  readonly protocol: string;
  readonly host: string;
}

/** The scheme the packaged page is served from. */
export const APP_SCHEME = "sokami";

/** The origin of the packaged page. */
export const APP_ORIGIN: PageOrigin = { protocol: `${APP_SCHEME}:`, host: "app" };

/** The address of the packaged page. */
export const APP_URL = `${APP_SCHEME}://app/index.html`;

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

/** Where a sokami:// request leads: a file inside the renderer output, or the status to answer with. */
export type AssetResolution = { status: 200; path: string } | { status: 403 } | { status: 404 };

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
  if (pathname.includes("\0")) return { status: 403 };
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

/** Answers one sokami:// request. `fetchFile` reads a file as a response with its content type. */
export async function serveAsset(
  root: string,
  request: { method: string; url: string },
  fetchFile: (path: string) => Promise<Response>,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
  const resolved = resolveAsset(root, request.url);
  if (resolved.status !== 200) return new Response(null, { status: resolved.status });
  return fetchFile(resolved.path);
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

/** Registers the scheme as standard and secure. Must run before the app is ready. */
export function registerAppScheme(protocol: Protocol): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

export interface SecurityOptions {
  app: App;
  protocol: Protocol;
  session: Session;
  /** The renderer output directory. */
  rendererRoot: string;
  origins: readonly PageOrigin[];
  fetchFile(path: string): Promise<Response>;
}

/** Installs the file handler, both permission handlers, and the per-webContents navigation rules. */
export function installSecurity(options: SecurityOptions): void {
  const { app, protocol, session, rendererRoot, origins, fetchFile } = options;

  protocol.handle(APP_SCHEME, (request) => serveAsset(rendererRoot, request, fetchFile));

  // Both are required: without them Electron grants every permission request.
  session.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    callback(allowPermission(permission, details.requestingUrl, details.isMainFrame, origins));
  });
  session.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) =>
    allowPermission(permission, details.requestingUrl ?? requestingOrigin, details.isMainFrame, origins),
  );

  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-navigate", (event, url) => {
      if (!isOwnOrigin(url, origins)) event.preventDefault();
    });
    // Blocked addresses are not handed to the system browser: the only way out is the native open-external call.
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => event.preventDefault());
  });
}
