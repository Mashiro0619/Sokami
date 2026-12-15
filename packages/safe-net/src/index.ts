// Unified outbound proxy + SSRF-hardened pinned-IP network transport (`@sokami/safe-net`).

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  buildElectronProxyConfig,
  createProxyAwareFetch,
  createWindowsProxyReader,
  type EffectiveProxy,
  fetchViaResolvedProxy,
  type ProxyFetchOptions,
  parseBypassList,
  parseWindowsProxyServer,
  parseWindowsRegistryOutput,
  proxiedFetch,
  type ResolveProxyEnv,
  resolveGlobalProxyFromSettings,
  resolveProxyEnvVars,
  resolveProxyUrl,
  shouldBypassProxy,
  stripBrackets,
  type WindowsProxySettings,
} from "./proxy.ts";
import {
  classifyIpAddress,
  createPinnedLookup,
  type DnsLookupFn,
  type IpClass,
  isLocalhostHostname,
  isMetadataOrInternalHostname,
  performPinnedFetch,
  type ResolvedAddress,
} from "./ssrf.ts";

export {
  buildElectronProxyConfig,
  classifyIpAddress,
  createPinnedLookup,
  createProxyAwareFetch,
  createWindowsProxyReader,
  type DnsLookupFn,
  type EffectiveProxy,
  fetchViaResolvedProxy,
  type IpClass,
  isLocalhostHostname,
  isMetadataOrInternalHostname,
  type ProxyFetchOptions,
  parseBypassList,
  parseWindowsProxyServer,
  parseWindowsRegistryOutput,
  performPinnedFetch,
  proxiedFetch,
  type ResolvedAddress,
  type ResolveProxyEnv,
  resolveGlobalProxyFromSettings,
  resolveProxyEnvVars,
  resolveProxyUrl,
  shouldBypassProxy,
  stripBrackets,
  type WindowsProxySettings,
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = ["authorization", "proxy-authorization", "x-api-key", "x-goog-api-key", "cookie"];
const MAX_SAFE_REDIRECTS = 5;

export interface SafeFetchOptions {
  /** Require `https:` scheme only (blocks `http:`). Default: `false`. */
  readonly httpsOnly?: boolean;
  /** Allow loopback targets (`127.0.0.0/8`, `::1`, `localhost`). Default: `false`. */
  readonly allowLoopback?: boolean;
  /** Allow RFC1918 / ULA private network targets (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`). Default: `false`. */
  readonly allowPrivate?: boolean;
  /** Allow TUN Fake-IP DNS results (`198.18.0.0/15`, e.g. Clash/Mihomo TUN). Literal IPs remain blocked. Default: `false`. */
  readonly allowTunFakeIp?: boolean;
  /** Allow embedded `user:pass@` URL credentials. Default: `false`. */
  readonly allowCredentials?: boolean;
  /** Effective outbound proxy configuration (defaults to direct when omitted). */
  readonly proxy?: EffectiveProxy;
  /** Optional custom Windows system proxy reader (for caching or tests). */
  readonly readWindowsProxy?: () => Promise<WindowsProxySettings>;
  /** Optional proxy env override (for tests). */
  readonly env?: ResolveProxyEnv;
  /** Optional custom DNS resolver (for tests). */
  readonly lookup?: DnsLookupFn;
  /** Skip DNS resolution (test harness escape hatch; static host/IP rules still apply). */
  readonly skipDnsCheck?: boolean;
  /**
   * When `true` and a trusted outbound proxy handles the request, allow proxy-side DNS resolution if local DNS
   * cannot resolve the public hostname (common in corporate/proxy-only networks). Static literal IP and metadata
   * host blocks still run unconditionally. Default: `true`.
   */
  readonly allowProxyDnsFallback?: boolean;
  /** Optional custom fetch implementation (for tests; SSRF validation still runs beforehand). */
  readonly fetchImpl?: typeof fetch;
  /** Optional extra per-IP validator (e.g. MCP's per-hop configured-host policy). */
  readonly checkIpClass?: (ipClass: IpClass, address: string, isLiteral: boolean) => void;
}

function defaultCheckIpClass(ipClass: IpClass, address: string, isLiteral: boolean, options: SafeFetchOptions): void {
  if (options.checkIpClass !== undefined) {
    options.checkIpClass(ipClass, address, isLiteral);
    return;
  }
  if (ipClass === "public") return;
  if (ipClass === "metadata") {
    throw new Error(`Blocked request to link-local/metadata address (${address})`);
  }
  if (ipClass === "loopback") {
    if (options.allowLoopback === true) return;
    throw new Error(`Blocked SSRF request to loopback address (${address})`);
  }
  if (ipClass === "private") {
    if (options.allowPrivate === true) return;
    throw new Error(`Blocked SSRF request to private network address (${address})`);
  }
  if (ipClass === "tun_fake_ip") {
    if (!isLiteral && options.allowTunFakeIp === true) return;
    throw new Error(`Blocked SSRF request to reserved TUN/benchmark address (${address})`);
  }
  throw new Error(`Blocked SSRF request to ${ipClass} address (${address})`);
}

function validateTargetSyntaxAndHost(target: URL, options: SafeFetchOptions): string {
  if (options.httpsOnly === true) {
    if (target.protocol !== "https:") {
      throw new Error(`Blocked insecure protocol "${target.protocol}"; https:// is required`);
    }
  } else if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${target.protocol}"; only http:// and https:// are allowed`);
  }
  if (options.allowCredentials !== true && (target.username !== "" || target.password !== "")) {
    throw new Error("URL must not contain embedded credentials");
  }
  const bareHost = stripBrackets(target.hostname).trim().toLowerCase().replace(/\.+$/u, "");
  if (bareHost === "") {
    throw new Error("URL must contain a valid hostname");
  }
  if (isMetadataOrInternalHostname(bareHost)) {
    throw new Error(`Blocked request to internal/metadata host "${bareHost}"`);
  }
  const ipVer = isIP(bareHost);
  if (ipVer !== 0) {
    defaultCheckIpClass(classifyIpAddress(bareHost), bareHost, true, options);
    return bareHost;
  }
  if (isLocalhostHostname(bareHost)) {
    defaultCheckIpClass("loopback", bareHost, true, options);
  }
  return bareHost;
}

async function resolveAndValidateAddresses(
  bareHost: string,
  options: SafeFetchOptions,
): Promise<readonly ResolvedAddress[]> {
  const ipVer = isIP(bareHost);
  if (ipVer !== 0) {
    return [{ address: bareHost, family: ipVer as 4 | 6 }];
  }
  const resolver: DnsLookupFn = options.lookup ?? ((host, opts) => dnsLookup(host, opts));
  const raw = await resolver(bareHost, { all: true, verbatim: true });
  if (raw.length === 0) {
    throw new Error(`DNS resolution returned no addresses for "${bareHost}"`);
  }
  const validated: ResolvedAddress[] = [];
  for (const rec of raw) {
    defaultCheckIpClass(classifyIpAddress(rec.address), rec.address, false, options);
    const family: 4 | 6 = rec.family === 6 || isIP(rec.address) === 6 ? 6 : 4;
    validated.push({ address: rec.address, family });
  }
  return validated;
}

async function safeSingleHop(target: URL, init: RequestInit | undefined, options: SafeFetchOptions): Promise<Response> {
  const bareHost = validateTargetSyntaxAndHost(target, options);

  if (options.fetchImpl !== undefined) {
    if (options.skipDnsCheck !== true && isIP(bareHost) === 0) {
      await resolveAndValidateAddresses(bareHost, options);
    }
    return options.fetchImpl(target.href, { ...init, redirect: "manual" });
  }

  // Resolve trusted user proxy independently from target SSRF validation so a local proxy (e.g. 127.0.0.1:7890)
  // is never blocked as a private/loopback target!
  const proxyUrl =
    options.proxy !== undefined && options.proxy.mode !== "direct"
      ? await resolveProxyUrl(target, options.proxy, {
          ...(options.env !== undefined ? { env: options.env } : {}),
          ...(options.readWindowsProxy !== undefined ? { readWindowsProxy: options.readWindowsProxy } : {}),
        })
      : undefined;

  if (proxyUrl !== undefined) {
    // Proxied path: pre-check local DNS when resolvable (blocking local DNS pointing to metadata/private IPs),
    // while permitting proxy-side DNS resolution in strict proxy-only networks where local DNS cannot resolve public hosts.
    if (options.skipDnsCheck !== true && isIP(bareHost) === 0) {
      try {
        await resolveAndValidateAddresses(bareHost, options);
      } catch (err) {
        const allowFallback = options.allowProxyDnsFallback !== false;
        if (!(allowFallback && isDnsResolutionMiss(err))) {
          throw err;
        }
      }
    }
    return proxiedFetch(proxyUrl, target.href, { ...init, redirect: "manual" });
  }

  // Direct path: fail-closed DNS validation + pinned-IP TCP socket (zero DNS rebinding TOCTOU!).
  if (options.skipDnsCheck === true && isIP(bareHost) === 0) {
    return fetch(target.href, { ...init, redirect: "manual" });
  }
  const addresses = await resolveAndValidateAddresses(bareHost, options);
  return performPinnedFetch(target, addresses, { ...init, redirect: "manual" });
}

function isDnsResolutionMiss(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "EAI_NONAME" ||
    code === "EAI_NODATA" ||
    code === "ESERVFAIL"
  );
}

/**
 * SSRF-hardened, proxy-aware `fetch` replacement:
 * - Validates target URL syntax, metadata hostnames, and IP ranges before any network I/O;
 * - Routes via Sokami's configured/system outbound proxy when applicable (decoupled from target SSRF checks);
 * - Pins direct TCP connections to the exact pre-validated DNS IP(s) and fails closed on DNS errors;
 * - When `redirect === "follow"`, re-validates every hop, blocks HTTPS->HTTP downgrade, and strips auth headers cross-origin.
 */
export async function safeFetch(
  input: string | URL | Request,
  init?: RequestInit,
  options: SafeFetchOptions = {},
): Promise<Response> {
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let currentUrl: URL;
  try {
    currentUrl = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }

  const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : "manual");
  // Fast path for non-following single-hop requests: preserve caller's original `init` (headers object & body)
  // untouched so mock `fetchImpl` callers and zero-copy bodies work identically to native `fetch`.
  if (redirectMode === "manual" || redirectMode === "error") {
    const res = await safeSingleHop(currentUrl, init, options);
    if (redirectMode === "error" && REDIRECT_STATUSES.has(res.status)) {
      await res.body?.cancel().catch(() => {});
      throw new TypeError(`Refused HTTP ${res.status} redirect (redirect mode is "error")`);
    }
    return res;
  }
  const baseReq = new Request(currentUrl.href, init);
  let method = baseReq.method;
  const signal = init?.signal ?? baseReq.signal;
  let headers = new Headers(baseReq.headers);
  let bodyBuffer: ArrayBuffer | null | undefined;
  if (method !== "GET" && method !== "HEAD" && baseReq.body !== null) {
    bodyBuffer = await baseReq.arrayBuffer();
  }

  for (let hop = 0; hop <= MAX_SAFE_REDIRECTS; hop += 1) {
    const hopInit: RequestInit = {
      method,
      headers,
      ...(bodyBuffer !== undefined && bodyBuffer !== null ? { body: bodyBuffer } : {}),
      signal,
      redirect: "manual",
    };
    const response = await safeSingleHop(currentUrl, hopInit, options);
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || location === null) {
      return response;
    }
    if (hop === MAX_SAFE_REDIRECTS) {
      await response.body?.cancel().catch(() => {});
      throw new TypeError("Too many redirects");
    }
    await response.body?.cancel().catch(() => {});
    const nextUrl = new URL(location, currentUrl);
    if (currentUrl.protocol === "https:" && nextUrl.protocol === "http:") {
      throw new Error(`Blocked insecure HTTPS-to-HTTP redirect downgrade to "${nextUrl.href}"`);
    }
    const nextHeaders = new Headers(headers);
    if (nextUrl.origin !== currentUrl.origin) {
      for (const h of SENSITIVE_REDIRECT_HEADERS) nextHeaders.delete(h);
    }
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET";
      bodyBuffer = null;
      nextHeaders.delete("content-length");
      nextHeaders.delete("content-type");
    }
    currentUrl = nextUrl;
    headers = nextHeaders;
  }
  throw new TypeError("Too many redirects");
}

/** Creates a `typeof fetch`-compatible function bound to a live proxy resolver and default SSRF policy. */
export function createSafeProxyFetch(
  getProxy: () => EffectiveProxy,
  defaultPolicy: Omit<SafeFetchOptions, "proxy"> = {},
): typeof globalThis.fetch {
  const readWindowsProxy = defaultPolicy.readWindowsProxy ?? createWindowsProxyReader();
  return (input, init) =>
    safeFetch(input, init, {
      ...defaultPolicy,
      proxy: getProxy(),
      readWindowsProxy,
    });
}
