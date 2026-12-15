// Outbound HTTP/HTTPS/SOCKS5 proxy transport, Windows WinINET system proxy resolver, and child/Electron proxy adapters.
// Pure Node stdlib — zero third-party runtime dependencies.

import { execFile } from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import tls from "node:tls";

/** Resolved outbound proxy directive shared across Host plugins, extensions, and Desktop main. */
export interface EffectiveProxy {
  readonly mode: "direct" | "system" | "custom";
  readonly url?: string | undefined;
  readonly noProxy?: string | undefined;
}

/** Windows system proxy registry values read from `HKCU\...\Internet Settings`. */
export interface WindowsProxySettings {
  readonly enabled: boolean;
  readonly server: string;
  readonly override: string;
}

const REG_INTERNET_SETTINGS = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const SYSTEM_PROXY_CACHE_MS = 5000;
const PROXY_HANDSHAKE_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = ["authorization", "proxy-authorization", "x-api-key", "x-goog-api-key", "cookie"];

/** Parses `reg query` stdout for `ProxyEnable`, `ProxyServer`, and `ProxyOverride`. */
export function parseWindowsRegistryOutput(stdout: string): WindowsProxySettings {
  const enableMatch = /\bProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i.exec(stdout);
  const serverMatch = /\bProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
  const overrideMatch = /\bProxyOverride\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
  return {
    enabled: enableMatch !== null && Number.parseInt(enableMatch[1] ?? "0", 16) !== 0,
    server: (serverMatch?.[1] ?? "").trim(),
    override: (overrideMatch?.[1] ?? "").trim(),
  };
}

function regExePath(): string {
  const root = process.env.SystemRoot;
  return root !== undefined && root !== "" ? join(root, "System32", "reg.exe") : "reg";
}

function queryWindowsSystemProxy(): Promise<{ ok: boolean; value: WindowsProxySettings }> {
  return new Promise((resolve) => {
    execFile(regExePath(), ["query", REG_INTERNET_SETTINGS], { windowsHide: true, timeout: 3000 }, (error, stdout) => {
      if (error !== null) {
        resolve({ ok: false, value: { enabled: false, server: "", override: "" } });
        return;
      }
      resolve({ ok: true, value: parseWindowsRegistryOutput(stdout) });
    });
  });
}

/**
 * Creates a per-instance Windows system proxy reader with a short TTL cache so there is no module-level
 * mutable state across service instances. Transient `reg.exe` errors are not cached.
 */
export function createWindowsProxyReader(): () => Promise<WindowsProxySettings> {
  let cached: { at: number; value: WindowsProxySettings } | undefined;
  return async () => {
    const now = Date.now();
    if (cached !== undefined && now - cached.at < SYSTEM_PROXY_CACHE_MS) {
      return cached.value;
    }
    const result = await queryWindowsSystemProxy();
    if (result.ok) cached = { at: Date.now(), value: result.value };
    return result.value;
  };
}

/** Strips enclosing `[` and `]` from WHATWG URL IPv6 literal hostnames (`"[::1]"` -> `"::1"`). */
export function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function safeDecodeURIComponent(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Splits a comma- or semicolon-separated `NO_PROXY` / `ProxyOverride` string into trimmed patterns. */
export function parseBypassList(text: string): string[] {
  return text
    .split(/[,;]/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== "");
}

function isLoopbackHost(host: string): boolean {
  const bare = stripBrackets(host);
  return bare === "localhost" || bare === "::1" || /^127(?:\.\d{1,3}){3}$/.test(bare);
}

function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

/** Returns `true` when `target` matches any entry in `patterns` (supports `*`, `<local>`, `.domain`, `*.domain`, `127.*`, `host:port`). */
export function shouldBypassProxy(target: URL, patterns: readonly string[]): boolean {
  const bareHost = stripBrackets(target.hostname.toLowerCase());
  const port = target.port || (target.protocol === "https:" ? "443" : "80");

  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (pattern === "") continue;
    if (pattern === "*") return true;
    if (pattern === "<local>") {
      if (!bareHost.includes(".") || isLoopbackHost(bareHost)) return true;
      continue;
    }
    let patternHost = pattern;
    let patternPort: string | undefined;
    const colon = pattern.lastIndexOf(":");
    if (colon !== -1 && !pattern.includes("]")) {
      const maybePort = pattern.slice(colon + 1);
      if (/^\d+$/.test(maybePort)) {
        patternHost = pattern.slice(0, colon);
        patternPort = maybePort;
      }
    }
    if (patternPort !== undefined && patternPort !== port) continue;
    if (patternHost.startsWith(".")) {
      const suffix = patternHost.slice(1);
      if (bareHost === suffix || bareHost.endsWith(patternHost)) return true;
      continue;
    }
    if (patternHost.startsWith("*.")) {
      const suffix = patternHost.slice(2);
      if (bareHost === suffix || bareHost.endsWith(`.${suffix}`)) return true;
      continue;
    }
    if (patternHost.includes("*")) {
      if (globMatches(patternHost, bareHost)) return true;
      continue;
    }
    if (bareHost === stripBrackets(patternHost)) return true;
  }
  return false;
}

/** Parses Windows `ProxyServer` (`127.0.0.1:7890` or `http=...;https=...;socks=...`) for `targetProtocol`. */
export function parseWindowsProxyServer(server: string, targetProtocol: "http:" | "https:"): string | undefined {
  const trimmed = server.trim();
  if (trimmed === "") return undefined;
  if (!trimmed.includes("=")) {
    return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  }
  const map = new Map<string, string>();
  for (const entry of trimmed.split(";")) {
    const eq = entry.indexOf("=");
    if (eq === -1) continue;
    const scheme = entry.slice(0, eq).trim().toLowerCase();
    const addr = entry.slice(eq + 1).trim();
    if (scheme !== "" && addr !== "") map.set(scheme, addr);
  }
  const preferred = targetProtocol === "https:" ? ["https", "http", "socks"] : ["http", "socks"];
  for (const key of preferred) {
    const addr = map.get(key);
    if (addr === undefined) continue;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(addr)) return addr;
    return key === "socks" ? `socks5h://${addr}` : `http://${addr}`;
  }
  return undefined;
}

export interface ResolveProxyEnv {
  readonly HTTP_PROXY?: string | undefined;
  readonly http_proxy?: string | undefined;
  readonly HTTPS_PROXY?: string | undefined;
  readonly https_proxy?: string | undefined;
  readonly ALL_PROXY?: string | undefined;
  readonly all_proxy?: string | undefined;
  readonly NO_PROXY?: string | undefined;
  readonly no_proxy?: string | undefined;
}

/** Reads Sokami's global proxy configuration (`models.proxyMode`/`proxyUrl`/`noProxy`) from any settings service. */
export function resolveGlobalProxyFromSettings(settings: { get(key: string): unknown } | undefined): EffectiveProxy {
  if (settings === undefined) return { mode: "system" };
  let mode: unknown;
  let url: unknown;
  let noProxyRaw: unknown;
  try {
    mode = settings.get("models.proxyMode");
    url = settings.get("models.proxyUrl");
    noProxyRaw = settings.get("models.noProxy");
  } catch {
    return { mode: "system" };
  }
  const noProxy = typeof noProxyRaw === "string" ? noProxyRaw.trim() : "";
  if (mode === "direct") return { mode: "direct" };
  if (mode === "custom") {
    const trimmed = typeof url === "string" ? url.trim() : "";
    if (trimmed === "") return { mode: "direct" };
    return noProxy === "" ? { mode: "custom", url: trimmed } : { mode: "custom", url: trimmed, noProxy };
  }
  return noProxy === "" ? { mode: "system" } : { mode: "system", noProxy };
}

/** Converts `EffectiveProxy` into an Electron `session.setProxy(...)` configuration object. */
export function buildElectronProxyConfig(proxy: EffectiveProxy): {
  readonly mode: "system" | "direct" | "fixed_servers";
  readonly proxyRules?: string;
  readonly proxyBypassRules?: string;
} {
  if (proxy.mode === "direct") {
    return { mode: "direct" };
  }
  if (proxy.mode === "custom") {
    const rawUrl = proxy.url?.trim() ?? "";
    if (rawUrl === "") return { mode: "direct" };
    const bypass = proxy.noProxy?.trim() ?? "";
    const normalizedBypass = bypass === "" ? "<local>" : bypass;
    // Normalize `socks5h://` to Chromium's `socks5://` proxy rule syntax.
    const rules = rawUrl.replace(/^socks5h:\/\//i, "socks5://");
    return {
      mode: "fixed_servers",
      proxyRules: rules,
      proxyBypassRules: normalizedBypass,
    };
  }
  const bypass = proxy.noProxy?.trim() ?? "";
  return bypass === "" ? { mode: "system" } : { mode: "system", proxyBypassRules: bypass };
}

/**
 * Resolves concrete `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` environment variables for
 * external child processes (such as `git` or `npm`/`pnpm`), honoring `custom`, `direct`, `NO_PROXY`,
 * and Windows WinINET registry system proxy settings.
 */
export async function resolveProxyEnvVars(
  proxy: EffectiveProxy | undefined,
  options: {
    readonly env?: ResolveProxyEnv;
    readonly platform?: NodeJS.Platform;
    readonly readWindowsProxy?: () => Promise<WindowsProxySettings>;
  } = {},
): Promise<{
  readonly mode: "direct" | "custom" | "system";
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly allProxy?: string;
  readonly noProxy?: string;
}> {
  if (proxy === undefined) return { mode: "system" };
  if (proxy.mode === "direct") return { mode: "direct" };

  const userNoProxy = proxy.noProxy?.trim() ?? "";
  if (proxy.mode === "custom") {
    const url = proxy.url?.trim() ?? "";
    if (url === "") return { mode: "direct" };
    return {
      mode: "custom",
      httpProxy: url,
      httpsProxy: url,
      allProxy: url,
      ...(userNoProxy !== "" ? { noProxy: userNoProxy } : {}),
    };
  }

  // `system`: preserve explicit env vars first, else inspect Windows WinINET registry.
  const env = options.env ?? process.env;
  const envHttp = (env.HTTP_PROXY ?? env.http_proxy ?? "").trim();
  const envHttps = (env.HTTPS_PROXY ?? env.https_proxy ?? "").trim();
  const envAll = (env.ALL_PROXY ?? env.all_proxy ?? "").trim();
  const envNoProxy = (env.NO_PROXY ?? env.no_proxy ?? "").trim();
  const mergedNoProxy = [envNoProxy, userNoProxy].filter((s) => s !== "").join(",");
  if (envHttp !== "" || envHttps !== "" || envAll !== "") {
    return {
      mode: "system",
      ...(envHttp !== "" ? { httpProxy: envHttp } : {}),
      ...(envHttps !== "" ? { httpsProxy: envHttps } : {}),
      ...(envAll !== "" ? { allProxy: envAll } : {}),
      ...(mergedNoProxy !== "" ? { noProxy: mergedNoProxy } : {}),
    };
  }

  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const win =
      options.readWindowsProxy !== undefined
        ? await options.readWindowsProxy()
        : (await queryWindowsSystemProxy()).value;
    if (win.enabled && win.server !== "") {
      const httpProxy = parseWindowsProxyServer(win.server, "http:");
      const httpsProxy = parseWindowsProxyServer(win.server, "https:");
      const winNoProxy = win.override.trim().replaceAll(";", ",");
      const fullNoProxy = [winNoProxy, userNoProxy].filter((s) => s !== "").join(",");
      return {
        mode: "system",
        ...(httpProxy !== undefined ? { httpProxy } : {}),
        ...(httpsProxy !== undefined ? { httpsProxy } : {}),
        ...(httpsProxy !== undefined
          ? { allProxy: httpsProxy }
          : httpProxy !== undefined
            ? { allProxy: httpProxy }
            : {}),
        ...(fullNoProxy !== "" ? { noProxy: fullNoProxy } : {}),
      };
    }
  }
  return {
    mode: "system",
    ...(mergedNoProxy !== "" ? { noProxy: mergedNoProxy } : {}),
  };
}

/** Resolves the concrete proxy URL (or `undefined` for direct) for one target URL. */
export async function resolveProxyUrl(
  target: URL,
  proxy: EffectiveProxy | undefined,
  options: {
    env?: ResolveProxyEnv;
    platform?: NodeJS.Platform;
    readWindowsProxy?: () => Promise<WindowsProxySettings>;
  } = {},
): Promise<string | undefined> {
  if (proxy === undefined || proxy.mode === "direct") return undefined;
  if (target.protocol !== "http:" && target.protocol !== "https:") return undefined;
  const protocol = target.protocol;
  const userBypass = parseBypassList(proxy.noProxy ?? "");
  if (userBypass.length > 0 && shouldBypassProxy(target, userBypass)) return undefined;

  if (proxy.mode === "custom") {
    const custom = proxy.url?.trim() ?? "";
    return custom === "" ? undefined : custom;
  }

  // `system`: check standard proxy env vars first, then Windows system proxy registry.
  const env = options.env ?? process.env;
  const envBypass = parseBypassList(env.NO_PROXY ?? env.no_proxy ?? "");
  if (envBypass.length > 0 && shouldBypassProxy(target, envBypass)) return undefined;
  const envUrl =
    protocol === "https:"
      ? (env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy)
      : (env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? env.all_proxy);
  if (envUrl !== undefined && envUrl.trim() !== "") return envUrl.trim();

  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const win =
      options.readWindowsProxy !== undefined
        ? await options.readWindowsProxy()
        : (await queryWindowsSystemProxy()).value;
    if (!win.enabled || win.server === "") return undefined;
    const winBypass = parseBypassList(win.override);
    if (winBypass.length > 0 && shouldBypassProxy(target, winBypass)) return undefined;
    return parseWindowsProxyServer(win.server, protocol);
  }
  return undefined;
}

function proxyAuthHeader(proxyUrl: URL): string | undefined {
  if (proxyUrl.username === "" && proxyUrl.password === "") return undefined;
  const creds = `${safeDecodeURIComponent(proxyUrl.username)}:${safeDecodeURIComponent(proxyUrl.password)}`;
  return `Basic ${Buffer.from(creds, "utf8").toString("base64")}`;
}

function parseIpv6Bytes(address: string): Buffer {
  const withoutZone = address.split("%")[0] ?? address;
  const parts = withoutZone.split("::");
  const parseHalf = (segment: string): number[] => {
    if (segment === "") return [];
    const out: number[] = [];
    for (const token of segment.split(":")) {
      if (token.includes(".")) {
        const octets = token.split(".").map(Number);
        out.push(((octets[0] ?? 0) << 8) | (octets[1] ?? 0));
        out.push(((octets[2] ?? 0) << 8) | (octets[3] ?? 0));
      } else {
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };
  const left = parseHalf(parts[0] ?? "");
  const right = parts.length > 1 ? parseHalf(parts[1] ?? "") : [];
  const zeros = Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<number>(zeros).fill(0), ...right];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    buf.writeUInt16BE(groups[i] ?? 0, i * 2);
  }
  return buf;
}

function encodeSocks5Address(host: string): Buffer {
  const bare = stripBrackets(host);
  const version = net.isIP(bare);
  if (version === 4) {
    return Buffer.from([0x01, ...bare.split(".").map(Number)]);
  }
  if (version === 6) {
    return Buffer.concat([Buffer.from([0x04]), parseIpv6Bytes(bare)]);
  }
  const hostBytes = Buffer.from(bare, "utf8");
  if (hostBytes.length > 255) throw new Error("target hostname exceeds 255 bytes");
  return Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes]);
}

function readExact(socket: net.Socket, length: number, signal?: AbortSignal): Promise<Buffer> {
  if (length === 0) return Promise.resolve(Buffer.alloc(0));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let remaining = length;
    const cleanup = (): void => {
      socket.off("readable", onReadable);
      socket.off("error", onError);
      socket.off("end", onEnd);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      socket.destroy();
      reject(signal?.reason ?? new DOMException("This operation was aborted", "AbortError"));
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onEnd = (): void => {
      cleanup();
      reject(new Error("proxy connection closed unexpectedly"));
    };
    const onReadable = (): void => {
      while (remaining > 0) {
        const chunk = socket.read(remaining) as Buffer | null;
        if (chunk !== null) {
          chunks.push(chunk);
          remaining -= chunk.length;
          continue;
        }
        const available = socket.readableLength;
        if (available === 0) return;
        const partial = socket.read(Math.min(available, remaining)) as Buffer | null;
        if (partial === null) return;
        chunks.push(partial);
        remaining -= partial.length;
      }
      cleanup();
      resolve(chunks.length === 1 && chunks[0] !== undefined ? chunks[0] : Buffer.concat(chunks));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("readable", onReadable);
    socket.on("error", onError);
    socket.on("end", onEnd);
    onReadable();
  });
}

function withHandshakeTimeout(
  signal: AbortSignal | undefined,
  timeoutMs = PROXY_HANDSHAKE_TIMEOUT_MS,
): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const onOuter = (): void =>
    controller.abort(signal?.reason ?? new DOMException("This operation was aborted", "AbortError"));
  if (signal?.aborted) {
    onOuter();
    return { signal: controller.signal, dispose: () => {} };
  }
  signal?.addEventListener("abort", onOuter, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("proxy connection timed out")), timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuter);
    },
  };
}

/** Opens a SOCKS5/SOCKS5h TCP tunnel (RFC 1928 + optional RFC 1929 auth) to `targetHost:targetPort`. */
async function openSocks5Tunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  const handshake = withHandshakeTimeout(signal);
  const proxyHost = stripBrackets(proxyUrl.hostname);
  const proxyPort = proxyUrl.port === "" ? 1080 : Number(proxyUrl.port);
  const socket = net.connect({ host: proxyHost, port: proxyPort });
  try {
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        socket.destroy();
        reject(handshake.signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
      };
      if (handshake.signal.aborted) {
        onAbort();
        return;
      }
      handshake.signal.addEventListener("abort", onAbort, { once: true });
      socket.once("connect", () => {
        handshake.signal.removeEventListener("abort", onAbort);
        resolve();
      });
      socket.once("error", (err) => {
        handshake.signal.removeEventListener("abort", onAbort);
        reject(err);
      });
    });

    const hasAuth = proxyUrl.username !== "" || proxyUrl.password !== "";
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const greeting = await readExact(socket, 2, handshake.signal);
    if (greeting[0] !== 0x05) throw new Error(`SOCKS5 proxy invalid version: ${greeting[0]}`);
    const method = greeting[1];
    if (method === 0xff) throw new Error("SOCKS5 proxy rejected authentication methods");
    if (method === 0x02) {
      const user = Buffer.from(safeDecodeURIComponent(proxyUrl.username), "utf8");
      const pass = Buffer.from(safeDecodeURIComponent(proxyUrl.password), "utf8");
      if (user.length > 255 || pass.length > 255) throw new Error("SOCKS5 credentials exceed 255 bytes");
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const authReply = await readExact(socket, 2, handshake.signal);
      if (authReply[1] !== 0x00) throw new Error("SOCKS5 proxy authentication failed");
    } else if (method !== 0x00) {
      throw new Error(`SOCKS5 proxy selected unsupported auth method: ${method}`);
    }

    const addrBuf = encodeSocks5Address(targetHost);
    const portBuf = Buffer.allocUnsafe(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]));

    const header = await readExact(socket, 4, handshake.signal);
    if (header[0] !== 0x05 || header[1] !== 0x00) {
      throw new Error(`SOCKS5 proxy CONNECT failed (code ${header[1]})`);
    }
    const atyp = header[3];
    if (atyp === 0x01) {
      await readExact(socket, 4 + 2, handshake.signal);
    } else if (atyp === 0x03) {
      const lenBuf = await readExact(socket, 1, handshake.signal);
      await readExact(socket, (lenBuf[0] ?? 0) + 2, handshake.signal);
    } else if (atyp === 0x04) {
      await readExact(socket, 16 + 2, handshake.signal);
    } else {
      throw new Error(`SOCKS5 proxy invalid ATYP: ${atyp}`);
    }
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    handshake.dispose();
  }
}

/** Opens an HTTP(S) `CONNECT` tunnel to `targetHost:targetPort`. */
function openHttpConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const handshake = withHandshakeTimeout(signal);
    if (handshake.signal.aborted) {
      handshake.dispose();
      reject(handshake.signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
      return;
    }
    const isHttpsProxy = proxyUrl.protocol === "https:";
    const defaultPort = isHttpsProxy ? 443 : 80;
    const formattedTarget = net.isIPv6(stripBrackets(targetHost)) ? `[${stripBrackets(targetHost)}]` : targetHost;
    const authority = `${formattedTarget}:${targetPort}`;
    const headers: Record<string, string> = { Host: authority };
    const auth = proxyAuthHeader(proxyUrl);
    if (auth !== undefined) headers["Proxy-Authorization"] = auth;
    const mod = isHttpsProxy ? https : http;
    const req = mod.request({
      agent: false,
      hostname: stripBrackets(proxyUrl.hostname),
      port: proxyUrl.port === "" ? defaultPort : Number(proxyUrl.port),
      method: "CONNECT",
      path: authority,
      headers,
      signal: handshake.signal,
    });
    req.once("connect", (res, socket, head) => {
      handshake.dispose();
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`proxy CONNECT ${authority} failed with status ${res.statusCode ?? 0}`));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    req.once("error", (err) => {
      handshake.dispose();
      reject(err);
    });
    req.end();
  });
}

export function toNodeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (key.toLowerCase() === "accept-encoding") return;
    out[key] = value;
  });
  out["accept-encoding"] = "identity";
  return out;
}

export function toWebHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

/** Sends a single `fetch`-compatible HTTP/HTTPS request through an `http:`, `https:`, `socks5:`, or `socks5h:` proxy. */
export async function proxiedFetch(
  proxyUrlStr: string,
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const proxyUrl = new URL(proxyUrlStr);
  const request = new Request(input, init);
  const target = new URL(request.url);
  const signal = init?.signal ?? request.signal;
  if (signal.aborted) throw signal.reason ?? new DOMException("This operation was aborted", "AbortError");

  const method = request.method;
  const headers = toNodeHeaders(request.headers);
  const hasBody = method !== "GET" && method !== "HEAD" && request.body !== null;
  const bodyBuffer = hasBody ? Buffer.from(await request.arrayBuffer()) : undefined;
  if (bodyBuffer !== undefined && !("content-length" in headers)) {
    headers["content-length"] = String(bodyBuffer.length);
  }

  const bareTargetHost = stripBrackets(target.hostname);
  const targetPort = target.port === "" ? (target.protocol === "https:" ? 443 : 80) : Number(target.port);
  const isSocks = proxyUrl.protocol === "socks5:" || proxyUrl.protocol === "socks5h:";

  let tunnel: net.Socket | undefined;
  let directHttpProxy = false;
  if (isSocks) {
    tunnel = await openSocks5Tunnel(proxyUrl, bareTargetHost, targetPort, signal);
  } else if (target.protocol === "https:" || proxyUrl.protocol === "https:") {
    tunnel = await openHttpConnectTunnel(proxyUrl, bareTargetHost, targetPort, signal);
  } else {
    directHttpProxy = true;
  }

  const isHttpsTarget = target.protocol === "https:";
  const streamSocket =
    tunnel !== undefined && isHttpsTarget
      ? tls.connect({
          socket: tunnel,
          ...(net.isIP(bareTargetHost) === 0 ? { servername: bareTargetHost } : {}),
        })
      : tunnel;

  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      streamSocket?.destroy();
      reject(err);
    };

    const oneShotAgent =
      streamSocket === undefined
        ? undefined
        : Object.assign(new (isHttpsTarget ? https.Agent : http.Agent)({ keepAlive: false, maxSockets: 1 }), {
            createConnection: () => streamSocket,
          });
    const authHeader = proxyAuthHeader(proxyUrl);
    const req = directHttpProxy
      ? http.request({
          agent: false,
          hostname: stripBrackets(proxyUrl.hostname),
          port: proxyUrl.port === "" ? 80 : Number(proxyUrl.port),
          method,
          path: target.href,
          headers: {
            ...headers,
            host: target.host,
            ...(authHeader === undefined ? {} : { "proxy-authorization": authHeader }),
          },
          signal,
        })
      : (isHttpsTarget ? https : http).request({
          agent: oneShotAgent,
          hostname: bareTargetHost,
          port: targetPort,
          method,
          path: `${target.pathname}${target.search}`,
          headers: { ...headers, host: target.host, connection: "close" },
          signal,
        });

    if (directHttpProxy) {
      req.once("socket", (socket) => {
        if (socket.connecting) {
          const connectTimer = setTimeout(() => {
            req.destroy(new Error("proxy connect timed out"));
          }, PROXY_HANDSHAKE_TIMEOUT_MS);
          connectTimer.unref?.();
          const clear = (): void => clearTimeout(connectTimer);
          socket.once("connect", clear);
          socket.once("secureConnect", clear);
          socket.once("error", clear);
          socket.once("close", clear);
        }
      });
    }

    req.once("response", (res) => {
      if (settled) return;
      settled = true;
      const status = res.statusCode ?? 500;
      const resHeaders = toWebHeaders(res.headers);
      const noBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
      const body = noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
      const onAbort = (): void => {
        res.destroy();
        streamSocket?.destroy();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      res.once("close", () => signal.removeEventListener("abort", onAbort));
      resolve(new Response(body, { status, statusText: res.statusMessage ?? "", headers: resHeaders }));
    });
    req.once("error", fail);
    if (bodyBuffer !== undefined) req.write(bodyBuffer);
    req.end();
  });
}

export interface ProxyFetchOptions {
  readonly readWindowsProxy?: () => Promise<WindowsProxySettings>;
}

/**
 * Fetches `url` through `proxy` without following redirects (`redirect: "manual"` semantics).
 * Returns `null` when `proxy` is direct, no proxy applies, or `url` matches `NO_PROXY`.
 */
export async function fetchViaResolvedProxy(
  proxy: EffectiveProxy | undefined,
  url: string,
  init: RequestInit | undefined,
  options: ProxyFetchOptions = {},
): Promise<Response | null> {
  if (proxy === undefined || proxy.mode === "direct") return null;
  if (!URL.canParse(url)) return null;
  const target = new URL(url);
  const resolveOptions = options.readWindowsProxy === undefined ? {} : { readWindowsProxy: options.readWindowsProxy };
  const resolved = await resolveProxyUrl(target, proxy, resolveOptions);
  if (resolved === undefined) return null;
  return proxiedFetch(resolved, target.href, init);
}

/** Creates a `fetch` wrapper that routes requests through `proxy` when configured, falling back to `baseFetch` directly. */
export function createProxyAwareFetch(
  proxy: EffectiveProxy | undefined,
  baseFetch: typeof globalThis.fetch,
  options: ProxyFetchOptions = {},
): typeof globalThis.fetch {
  if (proxy === undefined || proxy.mode === "direct") return baseFetch;
  const resolveOptions = options.readWindowsProxy === undefined ? {} : { readWindowsProxy: options.readWindowsProxy };
  return async (input, init) => {
    const initialUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!URL.canParse(initialUrl)) return baseFetch(input, init);
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    let currentInput: string | URL | Request = input;
    let currentInit: RequestInit | undefined = init;
    let currentUrl = new URL(initialUrl);
    let bufferedBody: ArrayBuffer | null | undefined;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const resolved = await resolveProxyUrl(currentUrl, proxy, resolveOptions);
      if (resolved === undefined) {
        return baseFetch(currentInput, currentInit);
      }
      const baseReq = new Request(currentInput, currentInit);
      const method = baseReq.method;
      if (bufferedBody === undefined && method !== "GET" && method !== "HEAD" && baseReq.body !== null) {
        bufferedBody = await baseReq.arrayBuffer();
      }
      const nextInit: RequestInit = {
        method,
        headers: baseReq.headers,
        ...(bufferedBody !== undefined && bufferedBody !== null ? { body: bufferedBody } : {}),
        ...(signal !== undefined ? { signal } : {}),
      };
      const response = await proxiedFetch(resolved, currentUrl.href, nextInit);
      const location = response.headers.get("location");
      if (!REDIRECT_STATUSES.has(response.status) || location === null || redirectMode === "manual") {
        return response;
      }
      if (redirectMode === "error") {
        throw new TypeError("redirect mode is set to error");
      }
      if (hop === MAX_REDIRECTS) {
        throw new TypeError("too many redirects");
      }
      await response.body?.cancel().catch(() => {});
      const nextUrl = new URL(location, currentUrl);
      const nextHeaders = new Headers(baseReq.headers);
      if (nextUrl.origin !== currentUrl.origin) {
        for (const header of SENSITIVE_REDIRECT_HEADERS) nextHeaders.delete(header);
      }
      let nextMethod = method;
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        nextMethod = "GET";
        bufferedBody = null;
        nextHeaders.delete("content-length");
        nextHeaders.delete("content-type");
      }
      currentUrl = nextUrl;
      currentInput = nextUrl.href;
      currentInit = {
        method: nextMethod,
        headers: nextHeaders,
        ...(bufferedBody !== undefined && bufferedBody !== null ? { body: bufferedBody } : {}),
        ...(signal !== undefined ? { signal } : {}),
        redirect: redirectMode,
      };
    }
    throw new TypeError("too many redirects");
  };
}
