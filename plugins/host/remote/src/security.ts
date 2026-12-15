// Security primitives for `@sokami/host-remote`: CSPRNG pairing codes & bearer tokens, sliding-window rate
// limiting (with IPv6 /64 bucketing & active-lockout preservation), DNS-rebinding-resistant Origin checks,
// hardened static asset resolution (NTFS ADS / symlink / casing), security headers, and URL discovery.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { extname, normalize, resolve, sep } from "node:path";
import { REMOTE_WS_PROTOCOL, type RemoteAccessUrl } from "./protocol.ts";

// Unambiguous Crockford Base32 (uppercase, no I, L, O, U).
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 8;
const TOKEN_PREFIX = "skm_";
const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^skm_[A-Za-z0-9_-]{43}$/;
const WS_TICKET_PREFIX = "wsk_";
const WS_TICKET_PATTERN = /^wsk_[A-Za-z0-9_-]{43}$/;
const HEX_STRICT_RE = /^[0-9a-f]+$/i;
const BEARER_SUBPROTOCOL_PREFIX = "bearer.";
const TICKET_SUBPROTOCOL_PREFIX = "ticket.";
const MAX_RATE_BUCKETS = 1024;
const CONTROL_CHAR_STRIP_RE = /[\p{Cc}\p{Cf}]/gu;
const CONTROL_CHAR_TEST_RE = /[\p{Cc}\p{Cf}]/u;
const FORBIDDEN_QUERY_PARAMS = new Set(["token", "access_token", "api_key", "apikey", "key"]);
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

/** Computes SHA-256 hex digest of a secret token or normalized pairing code. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Constant-time equality check over equal-length strict hexadecimal digests (never truncates invalid hex). */
export function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length === 0 || a.length !== b.length || a.length % 2 !== 0) return false;
  if (!HEX_STRICT_RE.test(a) || !HEX_STRICT_RE.test(b)) return false;
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  const expectedBytes = a.length / 2;
  if (bufA.byteLength !== expectedBytes || bufB.byteLength !== expectedBytes) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Generates a single-use 8-character Crockford Base32 pairing code formatted as `XXXX-XXXX` (40 bits entropy). */
export function generatePairingCode(): {
  readonly code: string;
  readonly normalized: string;
  readonly hash: string;
  readonly hint: string;
} {
  let raw = "";
  const bytes = randomBytes(CODE_LENGTH);
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    // 256 = 8 * 32: `byte & 31` is unbiased across the 32-char alphabet.
    raw += CODE_ALPHABET.charAt((bytes[i] ?? 0) & 31);
  }
  const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
  return {
    code,
    normalized: raw,
    hash: sha256Hex(raw),
    // Expose only 1 leading character (5 bits) as correlation hint for local UI.
    hint: `${raw.slice(0, 1)}•••-••••`,
  };
}

/** Normalizes user-entered pairing code (strips whitespace/dashes, uppercases, rejects invalid chars). */
export function normalizePairingCode(input: string): string | null {
  const cleaned = input.replace(/[\s-]+/g, "").toUpperCase();
  if (cleaned.length !== CODE_LENGTH) return null;
  for (let i = 0; i < cleaned.length; i += 1) {
    if (!CODE_ALPHABET.includes(cleaned.charAt(i))) return null;
  }
  return cleaned;
}

/** Generates a 256-bit CSPRNG bearer token (`skm_<43 base64url chars>`) and its SHA-256 hex hash. */
export function generateBearerToken(): { readonly token: string; readonly tokenHash: string } {
  const token = `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString("base64url")}`;
  return { token, tokenHash: sha256Hex(token) };
}

/** Validates shape of a bearer token before hashing and DB lookup. */
export function isValidBearerTokenShape(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

/** Generates a 256-bit single-use short-lived WebSocket upgrade ticket (`wsk_<43 base64url chars>`). */
export function generateWsTicket(): string {
  return `${WS_TICKET_PREFIX}${randomBytes(TOKEN_BYTES).toString("base64url")}`;
}

/** Validates shape of a single-use WebSocket upgrade ticket. */
export function isValidWsTicketShape(value: string): boolean {
  return WS_TICKET_PATTERN.test(value);
}

/** Sanitizes a paired device's display name (strips control/format chars, trims, enforces 1..80 chars). */
export function sanitizeDeviceName(raw: string, maxLength = 80): string | null {
  const cleaned = raw.replace(CONTROL_CHAR_STRIP_RE, "").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0 || cleaned.length > maxLength) return null;
  return cleaned;
}

/** Validates origin-form HTTP request target (`/...`, rejecting protocol-relative `//...` and `/\...`). */
export function parseOriginFormUrl(rawUrl: string | undefined, tls: boolean): URL | null {
  if (rawUrl === undefined || !rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.startsWith("/\\")) {
    return null;
  }
  try {
    return new URL(rawUrl, tls ? "https://localhost" : "http://localhost");
  } catch {
    return null;
  }
}

/** Strips `[...]` ONLY when both brackets wrap a valid IPv6 literal; rejects unmatched brackets and `[ipv4]`. */
function unwrapIpv6Literal(host: string): string | null {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") || trimmed.endsWith("]")) {
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
    const inner = trimmed.slice(1, -1);
    return isIP(inner) === 6 ? inner : null;
  }
  return isIP(trimmed) === 6 ? trimmed : null;
}

/** Returns canonical lowercase bracketless IPv6 address via URL parser, or `null` when not IPv6. */
function canonicalizeIpv6(host: string): string | null {
  const bare = unwrapIpv6Literal(host);
  if (bare === null) return null;
  const zoneIdx = bare.indexOf("%");
  const noZone = zoneIdx === -1 ? bare : bare.slice(0, zoneIdx);
  if (isIP(noZone) !== 6) return null;
  try {
    const u = new URL(`http://[${noZone}]/`);
    return u.hostname.slice(1, -1).toLowerCase();
  } catch {
    return null;
  }
}

/** Returns `true` when `host` is an IPv4 or IPv6 unspecified wildcard bind (`0.0.0.0`, `::`, `0:0:...`, `::0`). */
export function isWildcardBindHost(host: string): boolean {
  const trimmed = host.trim();
  if (trimmed === "0.0.0.0") return true;
  const v6 = canonicalizeIpv6(trimmed);
  return v6 === "::";
}

/** Validates and normalizes an explicit allowed origin (`http(s)://host[:port]`, no `*`, path, query, or userinfo). */
export function normalizeAllowedOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes("*") || trimmed.length > 512) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.hostname.includes("*")) return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return null;
  return parsed.origin;
}

export interface BoundServerIdentity {
  readonly bindHost: string;
  readonly boundPort: number;
  readonly tls: boolean;
}

function defaultPortFor(tls: boolean): number {
  return tls ? 443 : 80;
}

function isTrustedHostForServer(parsedHostUrl: URL, identity: BoundServerIdentity): boolean {
  const reqPort = parsedHostUrl.port === "" ? defaultPortFor(identity.tls) : Number(parsedHostUrl.port);
  if (reqPort !== identity.boundPort) return false;

  const reqHost = parsedHostUrl.hostname.toLowerCase();
  const bindTrimmed = identity.bindHost.trim().toLowerCase();

  if (isLoopbackHost(bindTrimmed)) {
    return reqHost === "localhost" || isLoopbackHost(reqHost);
  }

  if (isWildcardBindHost(bindTrimmed)) {
    if (reqHost === "localhost" || isLoopbackHost(reqHost)) return true;
    const reqBare = unwrapIpv6Literal(reqHost) ?? reqHost;
    if (isIP(reqBare) === 0) {
      // Non-IP custom hostnames (e.g. Tailscale MagicDNS / reverse proxy) must be explicitly listed in allowedOrigins
      // to stop DNS rebinding attacks.
      return false;
    }
    const reqV6 = canonicalizeIpv6(reqBare);
    const ifaces = networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (entries === undefined) continue;
      for (const info of entries) {
        if (info.family === "IPv4" && info.address === reqBare) return true;
        if (info.family === "IPv6" && reqV6 !== null && canonicalizeIpv6(info.address) === reqV6) return true;
      }
    }
    return false;
  }

  // Specific IP or configured hostname bind: allow exact canonical match only.
  const bindV6 = canonicalizeIpv6(bindTrimmed);
  const reqV6 = canonicalizeIpv6(reqHost);
  if (bindV6 !== null && reqV6 !== null) return bindV6 === reqV6;
  return reqHost === bindTrimmed;
}

function parseHostHeaderUrl(hostHeader: string | undefined, tls: boolean): URL | null {
  if (hostHeader === undefined) return null;
  const trimmedHost = hostHeader.trim();
  if (trimmedHost.length === 0 || trimmedHost.length > 260 || /[\s/@\\?#]/.test(trimmedHost)) {
    return null;
  }
  const scheme = tls ? "https:" : "http:";
  let hostUrl: URL;
  try {
    hostUrl = new URL(`${scheme}//${trimmedHost}`);
  } catch {
    return null;
  }
  if (
    hostUrl.username !== "" ||
    hostUrl.password !== "" ||
    hostUrl.pathname !== "/" ||
    hostUrl.search !== "" ||
    hostUrl.hash !== ""
  ) {
    return null;
  }
  return hostUrl;
}

function effectivePortForUrl(url: URL): number {
  if (url.port !== "") return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

function hostMatchesAllowedOrigin(hostUrl: URL, allowedUrl: URL): boolean {
  if (hostUrl.hostname.toLowerCase() !== allowedUrl.hostname.toLowerCase()) return false;
  // Reverse-proxy HTTPS->HTTP termination may send `Host: example.com:443` while `allowedOrigins` has
  // `https://example.com` (default port 443 omitted in `allowedUrl.port`), or `Host: example.com` without port.
  if (hostUrl.port === "") {
    return allowedUrl.port === "";
  }
  return Number(hostUrl.port) === effectivePortForUrl(allowedUrl);
}

function normalizeSecFetchSite(header: string | readonly string[] | undefined): string | null {
  if (header === undefined) return null;
  const first = Array.isArray(header) ? header[0] : header;
  if (typeof first !== "string") return null;
  const trimmed = first.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/** Validates HTTP `Host` header against bound server identity or explicitly allowed origins (DNS-rebinding defense). */
export function isHostHeaderTrusted(
  hostHeader: string | undefined,
  identity: BoundServerIdentity,
  allowedOrigins: readonly string[],
): boolean {
  const hostUrl = parseHostHeaderUrl(hostHeader, identity.tls);
  if (hostUrl === null) return false;
  if (isTrustedHostForServer(hostUrl, identity)) return true;
  for (const entry of allowedOrigins) {
    const allowed = normalizeAllowedOrigin(entry);
    if (allowed === null) continue;
    try {
      if (hostMatchesAllowedOrigin(hostUrl, new URL(allowed))) return true;
    } catch {
      // Ignore malformed entry.
    }
  }
  return false;
}

/**
 * Validates the `Origin`, `Host`, and optional `Sec-Fetch-Site` headers for CSWSH & DNS-rebinding defense (F-P1-07).
 * - HTTP `Host` MUST ALWAYS match bound server identity or an explicitly allowed origin (never bypassed by `Origin`).
 * - `Sec-Fetch-Site: cross-site` is rejected unless `Origin` explicitly matches an entry in `allowedOrigins`.
 * - Absent `Origin`: allowed when `Host` is trusted and `Sec-Fetch-Site` is not `"cross-site"`
 *   (covers native Android OkHttp, Node CLI, and same-origin requests while blocking DNS rebinding & cross-site CSRF).
 * - `"null"` or malformed origin: ALWAYS rejected.
 * - Exact match in `allowedOrigins` (with trusted `Host`): allowed.
 * - Same authority as `Host` matching bound server identity or reverse-proxy `allowedOrigins`: allowed.
 */
export function isOriginAllowed(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  identity: BoundServerIdentity,
  allowedOrigins: readonly string[],
  secFetchSite?: string | readonly string[],
): boolean {
  if (!isHostHeaderTrusted(hostHeader, identity, allowedOrigins)) return false;

  const fetchSite = normalizeSecFetchSite(secFetchSite);
  if (originHeader === undefined) {
    return fetchSite !== "cross-site";
  }
  const normalized = normalizeAllowedOrigin(originHeader);
  if (normalized === null) return false;

  for (const entry of allowedOrigins) {
    const allowed = normalizeAllowedOrigin(entry);
    if (allowed !== null && allowed === normalized) return true;
  }

  if (fetchSite === "cross-site") return false;

  const hostUrl = parseHostHeaderUrl(hostHeader, identity.tls);
  if (hostUrl === null) return false;
  if (hostUrl.origin !== normalized) return false;
  return isTrustedHostForServer(hostUrl, identity);
}

/** Checks `Authorization: Bearer <token>` header shape (shared by `/ws` and `/api/auth-check`). */
export function extractAuthorizationBearer(headers: IncomingHttpHeaders): string | null | "invalid" {
  const authHeader = headers.authorization;
  if (typeof authHeader !== "string" || authHeader.trim().length === 0) return null;
  const match = /^Bearer[ \t]+(\S+)$/i.exec(authHeader.trim());
  if (match?.[1] !== undefined && isValidBearerTokenShape(match[1])) {
    return match[1];
  }
  return "invalid";
}

export type WsAuthExtraction =
  | { readonly ok: true; readonly kind: "bearer"; readonly token: string }
  | { readonly ok: true; readonly kind: "ticket"; readonly ticket: string }
  | { readonly ok: false; readonly status: 400 | 401; readonly reason: string };

/**
 * Extracts authentication credentials from a WebSocket upgrade request.
 * Supports:
 *  1. `Authorization: Bearer <token>` (native Android/Node clients)
 *  2. `Sec-WebSocket-Protocol: sokami-rpc, ticket.<wsk_...>` (short-lived single-use browser upgrade ticket; F-P1-06)
 *  3. `Sec-WebSocket-Protocol: sokami-rpc, bearer.<token>` (legacy browser fallback; server echoes ONLY `sokami-rpc`!)
 * Explicitly REJECTS tokens passed via URL query string (case-insensitive) and duplicate auth subprotocols with HTTP 400.
 */
export function extractWsAuth(parsedUrl: URL, headers: IncomingHttpHeaders): WsAuthExtraction {
  for (const key of parsedUrl.searchParams.keys()) {
    if (FORBIDDEN_QUERY_PARAMS.has(key.toLowerCase())) {
      return { ok: false, status: 400, reason: "Tokens in URL query string are forbidden" };
    }
  }

  const rawProtocols = headers["sec-websocket-protocol"];
  const protoList =
    typeof rawProtocols === "string"
      ? rawProtocols
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : [];
  const wantsSokamiProtocol = protoList.includes(REMOTE_WS_PROTOCOL);
  const bearerProtos = protoList.filter((item) => item.startsWith(BEARER_SUBPROTOCOL_PREFIX));
  const ticketProtos = protoList.filter((item) => item.startsWith(TICKET_SUBPROTOCOL_PREFIX));
  if (bearerProtos.length + ticketProtos.length > 1) {
    return { ok: false, status: 400, reason: "Multiple authentication subprotocols are not allowed" };
  }

  const headerBearer = extractAuthorizationBearer(headers);
  if (headerBearer === "invalid") {
    return { ok: false, status: 401, reason: "Invalid Authorization header" };
  }
  if (headerBearer !== null) {
    return { ok: true, kind: "bearer", token: headerBearer };
  }

  const ticketProto = ticketProtos[0];
  if (ticketProto !== undefined) {
    if (!wantsSokamiProtocol) {
      return { ok: false, status: 400, reason: `Missing ${REMOTE_WS_PROTOCOL} WebSocket subprotocol` };
    }
    const ticket = ticketProto.slice(TICKET_SUBPROTOCOL_PREFIX.length);
    if (!isValidWsTicketShape(ticket)) {
      return { ok: false, status: 401, reason: "Invalid WebSocket ticket" };
    }
    return { ok: true, kind: "ticket", ticket };
  }

  const bearerProto = bearerProtos[0];
  if (bearerProto !== undefined) {
    if (!wantsSokamiProtocol) {
      return { ok: false, status: 400, reason: `Missing ${REMOTE_WS_PROTOCOL} WebSocket subprotocol` };
    }
    const token = bearerProto.slice(BEARER_SUBPROTOCOL_PREFIX.length);
    if (!isValidBearerTokenShape(token)) {
      return { ok: false, status: 401, reason: "Invalid bearer token" };
    }
    return { ok: true, kind: "bearer", token };
  }

  return { ok: false, status: 401, reason: "Missing authentication token" };
}

/** Bounded sliding-window failure limiter with LRU recency refresh and active-lockout preservation. */
export class SlidingWindowLimiter {
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, number[]>();

  constructor(maxFailures: number, windowMs: number, now: () => number = Date.now) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.now = now;
  }

  /** Returns retry-after seconds (>0) when blocked, or `0` when allowed. */
  retryAfterSeconds(key: string): number {
    const current = this.now();
    const list = this.pruneKey(key, current);
    if (list.length < this.maxFailures) return 0;
    const oldest = list[0] ?? current;
    return Math.max(1, Math.ceil((oldest + this.windowMs - current) / 1000));
  }

  /** Records one failure for `key` (refreshing LRU order) and returns the new failure count in the window. */
  recordFailure(key: string): number {
    const current = this.now();
    if (!this.buckets.has(key) && this.buckets.size >= MAX_RATE_BUCKETS) {
      this.evictOne(current);
    }
    const list = this.pruneKey(key, current);
    if (list.length < this.maxFailures * 2) {
      list.push(current);
    }
    // Delete & re-insert so iteration order tracks recency rather than first-seen FIFO.
    this.buckets.delete(key);
    this.buckets.set(key, list);
    return list.length;
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  clear(): void {
    this.buckets.clear();
  }

  private pruneKey(key: string, current: number): number[] {
    const list = this.buckets.get(key);
    if (list === undefined) return [];
    const cutoff = current - this.windowMs;
    const kept = list.filter((ts) => ts > cutoff);
    if (kept.length === 0) {
      this.buckets.delete(key);
      return [];
    }
    if (kept.length !== list.length) {
      this.buckets.set(key, kept);
    }
    return kept;
  }

  private evictOne(current: number): void {
    for (const key of [...this.buckets.keys()]) {
      this.pruneKey(key, current);
    }
    if (this.buckets.size < MAX_RATE_BUCKETS) return;
    // Prefer evicting non-locked (low-count) buckets before actively locked-out attackers.
    for (const [key, list] of this.buckets) {
      if (list.length < this.maxFailures) {
        this.buckets.delete(key);
        return;
      }
    }
    const first = this.buckets.keys().next();
    if (!first.done) {
      this.buckets.delete(first.value);
    }
  }
}

/** Applies hardened security headers to every HTTP response from `@sokami/host-remote`. */
export function applySecurityHeaders(res: ServerResponse, tls: boolean, cacheControl: string): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cache-Control", cacheControl);
  if (cacheControl.includes("no-store")) {
    res.setHeader("Pragma", "no-cache");
  }
  // Cross-origin Host pairing & WebSocket connections are explicitly supported (`https:`/`wss:` under TLS).
  const connectSrc = tls ? "connect-src 'self' https: wss:" : "connect-src 'self' http: https: ws: wss:";
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      connectSrc,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
    ].join("; "),
  );
  if (tls) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000");
  }
}

export interface ResolvedStaticFile {
  readonly filePath: string;
  readonly size: number;
  readonly contentType: string;
  readonly cacheControl: string;
}

function isInsideRoot(target: string, rootPrefix: string): boolean {
  if (process.platform === "win32") {
    return target.toLowerCase().startsWith(rootPrefix.toLowerCase());
  }
  return target.startsWith(rootPrefix);
}

function hasUnsafeWindowsSegment(relPosix: string): boolean {
  if (process.platform !== "win32") return false;
  if (relPosix.includes(":")) return true;
  for (const segment of relPosix.split("/")) {
    if (segment.length === 0) continue;
    if (segment.endsWith(".") || segment.endsWith(" ")) return true;
    if (WINDOWS_RESERVED_NAME_RE.test(segment)) return true;
  }
  return false;
}

/**
 * Safely resolves a request pathname under `webRootReal` using `realpathSync.native` containment.
 * Blocks `..` traversal, encoded `%2e%2e`, backslashes, null bytes, NTFS ADS (`::$DATA`),
 * Windows reserved device names / trailing dots, and symlinks.
 */
export function resolveStaticFile(
  webRootReal: string,
  rawPathname: string,
  acceptHeader: string | undefined,
): ResolvedStaticFile | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\") || CONTROL_CHAR_TEST_RE.test(decoded)) {
    return null;
  }
  if (process.platform === "win32" && decoded.includes(":")) {
    return null;
  }
  const normalizedUrlPath = normalize(decoded === "/" ? "/index.html" : decoded);
  const rel = normalizedUrlPath.replace(/^[/\\]+/, "");
  const relPosix = rel.replaceAll("\\", "/");
  if (rel.startsWith("..") || rel.includes(`..${sep}`) || relPosix.includes("/../") || relPosix === "..") {
    return null;
  }
  if (hasUnsafeWindowsSegment(relPosix)) {
    return null;
  }

  const rootPrefix = webRootReal.endsWith(sep) ? webRootReal : `${webRootReal}${sep}`;
  const candidate = resolve(webRootReal, rel);
  if (candidate !== webRootReal && !isInsideRoot(candidate, rootPrefix)) {
    return null;
  }

  const tryFile = (pathToCheck: string, isImmutableAsset: boolean): ResolvedStaticFile | null => {
    if (!existsSync(pathToCheck)) return null;
    try {
      const lstat = lstatSync(pathToCheck);
      if (lstat.isSymbolicLink() || !lstat.isFile()) return null;
      const real = realpathSync.native(pathToCheck);
      if (!isInsideRoot(real, rootPrefix)) return null;
      const st = statSync(real);
      if (!st.isFile()) return null;
      const ext = extname(real).toLowerCase();
      const contentType = MIME_BY_EXT[ext] ?? "application/octet-stream";
      const cacheControl =
        ext === ".html" ? "no-store" : isImmutableAsset ? "public, max-age=31536000, immutable" : "public, max-age=300";
      return { filePath: real, size: st.size, contentType, cacheControl };
    } catch {
      return null;
    }
  };

  // Determine immutable asset status from the *normalized* relative path, not raw `/assets/../...`.
  const isAsset = relPosix.startsWith("assets/");
  const direct = tryFile(candidate, isAsset);
  if (direct !== null) return direct;

  // SPA navigation fallback: only extensionless paths accepting text/html (never /api/* or missing .js/.css).
  if (
    !decoded.startsWith("/api/") &&
    decoded !== "/api" &&
    decoded !== "/ws" &&
    extname(relPosix) === "" &&
    (acceptHeader === undefined || acceptHeader.includes("text/html") || acceptHeader.includes("*/*"))
  ) {
    return tryFile(resolve(webRootReal, "index.html"), false);
  }
  return null;
}

/** Returns `true` when `host` resolves solely to a local loopback interface (handles all IPv6 forms). */
export function isLoopbackHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  if (trimmed === "localhost") return true;
  if (isIP(trimmed) === 4) return trimmed.startsWith("127.");
  const v6 = canonicalizeIpv6(trimmed);
  if (v6 === null) return false;
  if (v6 === "::1") return true;
  // IPv4-mapped IPv6 `::ffff:127.x.y.z` canonicalizes to `::ffff:7fXX:XXXX` in Node URL parser.
  return /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(v6);
}

/** Returns `true` when `ipv4` falls inside Tailscale's CGNAT range (`100.64.0.0/10`). */
export function isTailscaleIpv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const parts = address.split(".").map(Number);
  return parts[0] === 100 && (parts[1] ?? 0) >= 64 && (parts[1] ?? 0) <= 127;
}

/** Returns `true` when `ipv6` falls inside Tailscale's ULA range (`fd7a:115c:a1e0::/48`). */
export function isTailscaleIpv6(address: string): boolean {
  const v6 = canonicalizeIpv6(address);
  return v6?.startsWith("fd7a:115c:a1e0:") === true;
}

/** Normalizes `socket.remoteAddress` (strips IPv6 `%zone` and case-insensitive `::ffff:` IPv4-mapped prefix). */
export function normalizeRemoteIp(raw: string | undefined): string {
  if (raw === undefined || raw.trim().length === 0) return "unknown";
  let trimmed = raw.trim();
  const zoneIdx = trimmed.indexOf("%");
  if (zoneIdx !== -1) trimmed = trimmed.slice(0, zoneIdx);
  if (trimmed.toLowerCase().startsWith("::ffff:")) {
    const mapped = trimmed.slice(7);
    if (isIP(mapped) === 4) return mapped;
  }
  return trimmed.toLowerCase();
}

function expandIpv6Groups(canonical: string): string[] | null {
  const [head, tail] = canonical.split("::");
  const headParts = head !== undefined && head.length > 0 ? head.split(":") : [];
  const tailParts = tail !== undefined && tail.length > 0 ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (missing < 0) return null;
  const full =
    tail === undefined ? headParts : [...headParts, ...Array.from({ length: missing }, () => "0"), ...tailParts];
  if (full.length !== 8) return null;
  return full.map((g) => g.padStart(4, "0"));
}

/** Returns the rate-limit bucket key for an IP (IPv4 `/32`, IPv6 `/64` prefix to defeat address rotation). */
export function rateLimitKeyForIp(normalizedIp: string): string {
  if (isIP(normalizedIp) !== 6) return normalizedIp;
  const v6 = canonicalizeIpv6(normalizedIp);
  if (v6 === null) return normalizedIp;
  if (v6 === "::1") return "::1";
  const groups = expandIpv6Groups(v6);
  if (groups === null) return v6;
  return `${groups.slice(0, 4).join(":")}::/64`;
}

function formatHostPort(address: string, port: number): string {
  const v6 = unwrapIpv6Literal(address);
  return v6 !== null ? `[${v6}]:${port}` : `${address}:${port}`;
}

/** Discovers concrete HTTP(S) & WS(S) access URLs for a bound host/port, prioritizing Tailscale & LAN. */
export function discoverAccessUrls(bindHost: string, port: number, tls: boolean): RemoteAccessUrl[] {
  if (port <= 0) return [];
  const httpScheme = tls ? "https" : "http";
  const wsScheme = tls ? "wss" : "ws";
  const make = (addr: string, kind: RemoteAccessUrl["kind"]): RemoteAccessUrl => {
    const hp = formatHostPort(addr, port);
    return { url: `${httpScheme}://${hp}`, wsUrl: `${wsScheme}://${hp}/ws`, kind };
  };

  const trimmed = bindHost.trim();
  if (trimmed !== "" && !isWildcardBindHost(trimmed)) {
    const v6 = canonicalizeIpv6(trimmed);
    const displayAddr = v6 ?? trimmed;
    const kind: RemoteAccessUrl["kind"] = isLoopbackHost(displayAddr)
      ? "loopback"
      : isTailscaleIpv4(displayAddr) || isTailscaleIpv6(displayAddr)
        ? "tailscale"
        : isIP(displayAddr) !== 0
          ? "lan"
          : "custom";
    return [make(displayAddr, kind)];
  }

  const isIpv6Wildcard = canonicalizeIpv6(trimmed) === "::";
  const loopback: RemoteAccessUrl[] = isIpv6Wildcard
    ? [make("127.0.0.1", "loopback"), make("::1", "loopback")]
    : [make("127.0.0.1", "loopback")];
  const tailscale: RemoteAccessUrl[] = [];
  const lan: RemoteAccessUrl[] = [];
  const seen = new Set<string>(isIpv6Wildcard ? ["127.0.0.1", "::1"] : ["127.0.0.1"]);

  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (entries === undefined) continue;
    for (const info of entries) {
      if (info.internal) continue;
      if (info.family === "IPv4") {
        if (seen.has(info.address)) continue;
        seen.add(info.address);
        if (isTailscaleIpv4(info.address)) tailscale.push(make(info.address, "tailscale"));
        else lan.push(make(info.address, "lan"));
      } else if (isIpv6Wildcard && info.family === "IPv6") {
        const v6 = canonicalizeIpv6(info.address);
        if (v6 === null || v6.startsWith("fe80:") || seen.has(v6)) continue;
        seen.add(v6);
        if (isTailscaleIpv6(v6)) tailscale.push(make(v6, "tailscale"));
        else lan.push(make(v6, "lan"));
      }
    }
  }
  return [...tailscale, ...lan, ...loopback];
}

/** Checks that a host string is valid syntax (IPv4, valid optionally-bracketed IPv6, or hostname). */
export function isValidBindHost(host: string): boolean {
  const trimmed = host.trim();
  if (trimmed.length === 0 || trimmed.length > 253) return false;
  if (/[\s/\\?#@]/.test(trimmed)) return false;
  if (trimmed.startsWith("[") || trimmed.endsWith("]")) {
    return unwrapIpv6Literal(trimmed) !== null;
  }
  if (isIP(trimmed) !== 0) return true;
  if (trimmed.includes(":")) return false;
  return /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(
    trimmed,
  );
}
