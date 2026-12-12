// Tier 2 Instantiable Egress Network Guard (inspired by Anthropic `sandbox-runtime`, Apache-2.0):
// - Single-resolution DNS-pinning `LookupFunction` blocking loopback, private/link-local, cloud metadata (IPv4/IPv6 +
//   embedded IPv4 transition prefixes), and live host NIC addresses against DNS rebinding SSRF.
// - Per-session `CredentialSentinelRegistry` minting length-matched `fake_value_<uuid>` tokens injected ONLY to each
//   credential's authorized `injectHosts` (headers + streaming body transform).
// - Instantiable per-session loopback HTTP + CONNECT proxy with Basic token attribution (`srt.<sid>:<token>`).

import { randomBytes, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction, connect as netConnect, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { Transform } from "node:stream";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function parseIpv4(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/u.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0] as number, nums[1] as number, nums[2] as number, nums[3] as number];
}

function expandIpv6(raw: string): number[] | null {
  const cleaned =
    raw
      .replace(/^\[|\]$/gu, "")
      .split("%")[0]
      ?.toLowerCase() ?? "";
  if (cleaned === "") return null;
  const halves = cleaned.split("::");
  if (halves.length > 2) return null;
  const parsePart = (side: string): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] as string;
      if (tok.includes(".") && i === tokens.length - 1) {
        const v4 = parseIpv4(tok);
        if (v4 === null) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parsePart(halves[0] as string);
  if (left === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1] as string);
  if (right === null) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

function extractEmbeddedIpv4s(groups: readonly number[]): Array<readonly [number, number, number, number]> {
  const g0 = groups[0] as number;
  const g1 = groups[1] as number;
  const g2 = groups[2] as number;
  const g3 = groups[3] as number;
  const g4 = groups[4] as number;
  const g5 = groups[5] as number;
  const g6 = groups[6] as number;
  const g7 = groups[7] as number;
  const out: Array<readonly [number, number, number, number]> = [];
  // IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96`, IPv4-translated `::ffff:0:0:0/96`
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    ((g4 === 0 && (g5 === 0xffff || g5 === 0)) || (g4 === 0xffff && g5 === 0))
  ) {
    out.push([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  // NAT64 well-known `64:ff9b::/96` and local-use `64:ff9b:1::/48` (RFC 8215)
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)) {
    out.push([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  // 6to4 `2002::/16`
  if (g0 === 0x2002) {
    out.push([(g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff]);
  }
  // Teredo `2001:0000::/32` (RFC 4380): check both server IPv4 (g2, g3) and XOR-inverted client IPv4 (g6, g7).
  if (g0 === 0x2001 && g1 === 0x0000) {
    out.push([(g2 >> 8) & 0xff, g2 & 0xff, (g3 >> 8) & 0xff, g3 & 0xff]);
    const inv6 = g6 ^ 0xffff;
    const inv7 = g7 ^ 0xffff;
    out.push([(inv6 >> 8) & 0xff, inv6 & 0xff, (inv7 >> 8) & 0xff, inv7 & 0xff]);
  }
  // ISATAP (RFC 5214): interface identifier `0000:5efe:w.x.y.z` or `0200:5efe:w.x.y.z`
  if ((g4 === 0x0000 || g4 === 0x0200) && g5 === 0x5efe) {
    out.push([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  return out;
}

function classifyIpv4Denial(v4: readonly [number, number, number, number], denyPrivate: boolean): string | null {
  const [a, b, c, d] = v4;
  if (a === 169 && b === 254) return "link-local / cloud metadata";
  if (a === 100 && b === 100 && c === 100 && d === 200) return "cloud metadata";
  if (a === 168 && b === 63 && c === 129 && d === 16) return "cloud metadata";
  if (a === 192 && b === 0 && c === 0 && d === 192) return "cloud metadata";
  if (a === 127) return "loopback";
  if (a === 0) return "unspecified";
  if (a >= 224) return "multicast/broadcast";
  if (denyPrivate) {
    if (a === 10) return "private RFC1918";
    if (a === 172 && b >= 16 && b <= 31) return "private RFC1918";
    if (a === 192 && b === 168) return "private RFC1918";
    if (a === 100 && b >= 64 && b <= 127) return "shared CGNAT";
  }
  return null;
}

function canonicalIpv6Key(groups: readonly number[]): string {
  return groups.map((g) => g.toString(16).padStart(4, "0")).join(":");
}

function hostLocalIps(): { readonly v4: Set<string>; readonly v6: Set<string> } {
  const v4 = new Set<string>();
  const v6 = new Set<string>();
  const ifaces = networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (list === undefined) continue;
    for (const info of list) {
      const raw = info.address?.split("%")[0]?.toLowerCase() ?? "";
      if (raw === "") continue;
      const fam = isIP(raw);
      if (fam === 4) {
        v4.add(raw);
      } else if (fam === 6) {
        const g = expandIpv6(raw);
        if (g !== null) v6.add(canonicalIpv6Key(g));
      }
    }
  }
  return { v4, v6 };
}

/** Returns a denial class string if `rawIp` is forbidden (SSRF/metadata/private/host-NIC), or `null` if allowed. */
export function classifyDeniedResolvedIp(
  rawIp: string,
  options: { readonly denyPrivate?: boolean } = {},
): string | null {
  const denyPrivate = options.denyPrivate !== false;
  const trimmed = rawIp
    .trim()
    .replace(/^\[|\]$/gu, "")
    .toLowerCase();
  if (trimmed === "" || trimmed.includes("%")) return "invalid address";

  const family = isIP(trimmed);
  if (family === 4) {
    const v4 = parseIpv4(trimmed);
    if (v4 === null) return "invalid address";
    const cls = classifyIpv4Denial(v4, denyPrivate);
    if (cls !== null) return cls;
    if (hostLocalIps().v4.has(trimmed)) return "host network interface";
    return null;
  }
  if (family === 6) {
    const groups = expandIpv6(trimmed);
    if (groups === null) return "invalid address";
    const g0 = groups[0] as number;
    const g1 = groups[1] as number;
    if (groups.every((g, idx) => (idx === 7 ? g === 0 || g === 1 : g === 0))) return "loopback/unspecified";
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return "link-local";
    if ((g0 & 0xff00) === 0xff00) return "multicast";
    // Cloud metadata IPv6 prefixes (AWS, GCP, OCI, Scaleway, Linode, Alibaba)
    if (
      (g0 === 0xfd00 && (g1 === 0x0ec2 || g1 === 0x00c1 || g1 === 0x0042 || g1 === 0xa9fe || g1 === 0x0100)) ||
      (g0 === 0xfd20 && g1 === 0x00ce)
    ) {
      return "cloud metadata";
    }
    if (denyPrivate && g0 === 0x0064 && g1 === 0xff9b && groups[2] === 0x0001) return "NAT64 local-use";
    if (denyPrivate && (g0 & 0xfe00) === 0xfc00) return "private ULA";
    const localIps = hostLocalIps();
    for (const embedded of extractEmbeddedIpv4s(groups)) {
      const embDeny = classifyIpv4Denial(embedded, denyPrivate);
      if (embDeny !== null) return embDeny;
      const embStr = embedded.join(".");
      if (localIps.v4.has(embStr)) return "host network interface";
    }
    if (localIps.v6.has(canonicalIpv6Key(groups))) return "host network interface";
    return null;
  }
  return "invalid address";
}

/** Canonicalizes a proxy destination hostname, rejecting zone IDs, control characters, and oversizes. */
export function canonicalizeProxyHost(rawHost: string): string | null {
  const trimmed = rawHost.trim();
  if (trimmed === "" || trimmed.length > 255 || trimmed.includes("%")) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const c = trimmed.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f || c === 0x20) return null;
  }
  try {
    const parsed = new URL(`http://${trimmed.includes(":") && !trimmed.startsWith("[") ? `[${trimmed}]` : trimmed}/`);
    let host = parsed.hostname
      .replace(/^\[|\]$/gu, "")
      .replace(/\.+$/u, "")
      .toLowerCase();
    // Unwrap IPv4-mapped IPv6 literals to dotted IPv4 for uniform policy checks.
    if (isIP(host) === 6) {
      const g = expandIpv6(host);
      if (g !== null && g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
        const g6 = g[6] as number;
        const g7 = g[7] as number;
        host = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
      }
    }
    return host === "" ? null : host;
  } catch {
    return null;
  }
}

export function matchesDomainRule(host: string, pattern: string): boolean {
  const h = host.toLowerCase();
  const p = pattern.trim().toLowerCase().replace(/^\*\./u, ".");
  if (p === "") return false;
  if (p.startsWith(".")) return h.endsWith(p) && h.length > p.length;
  return h === p;
}

export interface EgressPolicy {
  readonly allowedDomains?: readonly string[];
  readonly deniedDomains?: readonly string[];
  readonly denyPrivate?: boolean;
}

export function isHostAllowedByPolicy(
  host: string,
  policy: EgressPolicy,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const canon = canonicalizeProxyHost(host);
  if (canon === null) return { ok: false, reason: "Invalid host" };
  for (const d of policy.deniedDomains ?? []) {
    if (matchesDomainRule(canon, d)) return { ok: false, reason: `Domain "${canon}" is denied by sandbox policy` };
  }
  if (policy.allowedDomains !== undefined && policy.allowedDomains.length > 0) {
    const matched = policy.allowedDomains.some((a) => matchesDomainRule(canon, a));
    if (!matched) return { ok: false, reason: `Domain "${canon}" is not in sandbox allowedDomains` };
  }
  if (isIP(canon) !== 0) {
    const deny = classifyDeniedResolvedIp(canon, { denyPrivate: policy.denyPrivate !== false });
    if (deny !== null) return { ok: false, reason: `Destination blocked (${deny})` };
  }
  return { ok: true };
}

/** Single-resolution DNS-pinning `LookupFunction` for `net.connect` (eliminates DNS rebinding TOCTOU). */
export function createPinnedLookup(policy: EgressPolicy): LookupFunction {
  return (hostname, options, callback) => {
    const allMode = typeof options === "object" && options !== null && options.all === true;
    const canon = canonicalizeProxyHost(hostname);
    if (canon === null) {
      callback(
        Object.assign(new Error("Invalid destination host"), { code: "ERR_SRT_RESOLVED_ADDRESS_DENIED" }),
        "",
        4,
      );
      return;
    }
    dnsLookup(canon, { all: true }, (err, addresses) => {
      if (err !== null) {
        callback(err, "", 4);
        return;
      }
      const allowed: Array<{ address: string; family: number }> = [];
      let denyClass: string | null = null;
      for (const rec of addresses) {
        const cls = classifyDeniedResolvedIp(rec.address, { denyPrivate: policy.denyPrivate !== false });
        if (cls !== null) {
          denyClass ??= cls;
        } else {
          allowed.push({ address: rec.address, family: rec.family });
        }
      }
      if (allowed.length === 0) {
        const denyErr = Object.assign(new Error(`Resolved destination blocked (${denyClass ?? "denied address"})`), {
          code: "ERR_SRT_RESOLVED_ADDRESS_DENIED",
        });
        callback(denyErr, "", 4);
        return;
      }
      if (allMode) {
        (callback as (e: null, addrs: Array<{ address: string; family: number }>) => void)(null, allowed);
      } else {
        const first = allowed[0] as { address: string; family: number };
        callback(null, first.address, first.family);
      }
    });
  };
}

interface RegisteredSentinel {
  readonly name: string;
  readonly sentinel: string;
  readonly realValue: string;
  readonly injectHosts: readonly string[];
}

/**
 * Instantiable per-session Credential Sentinel Registry:
 * mints length-matched `fake_value_<uuid>` tokens injected ONLY to each credential's authorized `injectHosts`.
 */
export class CredentialSentinelRegistry {
  private readonly byName = new Map<string, RegisteredSentinel>();
  private readonly entries: RegisteredSentinel[] = [];

  register(name: string, realValue: string, injectHosts: readonly string[]): string {
    const existing = this.byName.get(name);
    if (existing !== undefined && existing.realValue === realValue) {
      return existing.sentinel;
    }
    const base = `fake_value_${randomUUID()}`;
    const targetLen = Buffer.byteLength(realValue, "utf8");
    let sentinel = base;
    if (targetLen > base.length) {
      const padChars = "abcdefghijklmnopqrstuvwxyz0123456789_-";
      const extra = randomBytes(targetLen - base.length);
      let pad = "";
      for (let i = 0; i < extra.length; i += 1) {
        pad += padChars[(extra[i] as number) % padChars.length];
      }
      sentinel = `${base}${pad}`;
    }
    const rec: RegisteredSentinel = { name, sentinel, realValue, injectHosts: [...injectHosts] };
    this.byName.set(name, rec);
    this.entries.push(rec);
    return sentinel;
  }

  private matchingEntriesForHost(destHost: string): RegisteredSentinel[] {
    const canon = canonicalizeProxyHost(destHost);
    if (canon === null) return [];
    return this.entries.filter((e) => e.injectHosts.some((h) => matchesDomainRule(canon, h)));
  }

  hasEligibleEntriesForHost(destHost: string): boolean {
    return this.matchingEntriesForHost(destHost).length > 0;
  }

  substituteInHeaders(
    headers: Record<string, string | string[] | undefined>,
    destHost: string,
  ): Record<string, string | string[] | undefined> {
    const eligible = this.matchingEntriesForHost(destHost);
    if (eligible.length === 0) return { ...headers };
    const out: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === "string") {
        let next = v;
        for (const e of eligible) {
          if (next.includes(e.sentinel)) next = next.replaceAll(e.sentinel, e.realValue);
        }
        out[k] = next;
      } else if (Array.isArray(v)) {
        out[k] = v.map((item) => {
          let next = item;
          for (const e of eligible) {
            if (next.includes(e.sentinel)) next = next.replaceAll(e.sentinel, e.realValue);
          }
          return next;
        });
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  /** Byte-level streaming body substitution holding back `maxSentinelBytes - 1` trailing bytes (binary & split-UTF8 safe). */
  createBodyTransform(destHost: string): Transform {
    const eligible = this.matchingEntriesForHost(destHost).map((e) => ({
      needle: Buffer.from(e.sentinel, "utf8"),
      replacement: Buffer.from(e.realValue, "utf8"),
    }));
    const maxLen = eligible.reduce((m, e) => Math.max(m, e.needle.length), 0);
    let tail = Buffer.alloc(0);

    const replaceAllBytes = (buf: Buffer): Buffer => {
      let cur = buf;
      for (const { needle, replacement } of eligible) {
        if (needle.length === 0) continue;
        let idx = cur.indexOf(needle);
        if (idx === -1) continue;
        const parts: Buffer[] = [];
        let cursor = 0;
        while (idx !== -1) {
          if (idx > cursor) parts.push(cur.subarray(cursor, idx));
          parts.push(replacement);
          cursor = idx + needle.length;
          idx = cur.indexOf(needle, cursor);
        }
        if (cursor < cur.length) parts.push(cur.subarray(cursor));
        cur = Buffer.concat(parts);
      }
      return cur;
    };

    return new Transform({
      transform(chunk, _enc, cb) {
        if (eligible.length === 0) {
          cb(null, chunk);
          return;
        }
        const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const combined = tail.length > 0 ? Buffer.concat([tail, chunkBuf]) : chunkBuf;
        const replaced = replaceAllBytes(combined);
        const hold = Math.max(0, maxLen - 1);
        if (replaced.length <= hold) {
          tail = Buffer.from(replaced);
          cb();
        } else {
          const emit = replaced.subarray(0, replaced.length - hold);
          tail = Buffer.from(replaced.subarray(replaced.length - hold));
          cb(null, emit);
        }
      },
      flush(cb) {
        if (tail.length > 0) {
          this.push(replaceAllBytes(tail));
          tail = Buffer.alloc(0);
        }
        cb();
      },
    });
  }
}

export interface SessionEgressProxy {
  readonly port: number;
  readonly token: string;
  readonly sentinels: CredentialSentinelRegistry;
  proxyEnv(sessionLabel: string): Record<string, string>;
  close(): Promise<void>;
}

function stripHopByHop(headers: IncomingMessage["headers"]): Record<string, string | string[] | undefined> {
  const connTokens = new Set<string>();
  const conn = headers.connection;
  if (typeof conn === "string") {
    for (const t of conn.split(",")) {
      const clean = t.trim().toLowerCase();
      if (clean !== "") connTokens.add(clean);
    }
  }
  const out: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connTokens.has(lower)) continue;
    out[k] = v;
  }
  return out;
}

/** Starts an instantiable per-session loopback HTTP + CONNECT proxy with Basic token auth & DNS-pinning SSRF guard. */
export async function startSessionEgressProxy(policy: EgressPolicy = {}): Promise<SessionEgressProxy> {
  const token = randomBytes(18).toString("base64url");
  const sentinels = new CredentialSentinelRegistry();
  const pinnedLookup = createPinnedLookup(policy);

  const verifyProxyAuth = (header: string | undefined): boolean => {
    if (typeof header !== "string" || !header.startsWith("Basic ")) return false;
    try {
      const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep === -1) return false;
      return decoded.slice(sep + 1) === token;
    } catch {
      return false;
    }
  };

  const activeSockets = new Set<Socket>();
  const trackSocket = (sock: Socket): void => {
    activeSockets.add(sock);
    sock.once("close", () => {
      activeSockets.delete(sock);
    });
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!verifyProxyAuth(req.headers["proxy-authorization"])) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="sokami-sandbox"' });
      res.end("Proxy authentication required");
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? "");
    } catch {
      res.writeHead(400);
      res.end("Invalid proxy target URL");
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      res.writeHead(400);
      res.end("Unsupported proxy target protocol");
      return;
    }
    const verdict = isHostAllowedByPolicy(parsed.hostname, policy);
    if (!verdict.ok) {
      res.writeHead(403);
      res.end(verdict.reason);
      return;
    }
    const canonHost = canonicalizeProxyHost(parsed.hostname) ?? parsed.hostname;
    const cleanHeaders = sentinels.substituteInHeaders(stripHopByHop(req.headers), canonHost);
    // When body sentinel substitution may run, strip Content-Length so Node switches to chunked transfer encoding
    // instead of truncating or hanging if a secret's byte length differs from its sentinel.
    if (sentinels.hasEligibleEntriesForHost(canonHost)) {
      for (const key of Object.keys(cleanHeaders)) {
        if (key.toLowerCase() === "content-length") {
          delete cleanHeaders[key];
        }
      }
    }
    const requestFn = parsed.protocol === "https:" ? httpsRequest : httpRequest;
    const upstream = requestFn(
      {
        host: canonHost,
        port: parsed.port !== "" ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80,
        method: req.method ?? "GET",
        path: `${parsed.pathname}${parsed.search}`,
        headers: cleanHeaders,
        lookup: pinnedLookup,
        timeout: 30_000,
      },
      (upRes) => {
        const responseHeaders = stripHopByHop(upRes.headers);
        res.writeHead(upRes.statusCode ?? 502, responseHeaders);
        upRes.on("error", () => {
          if (!res.destroyed) res.destroy();
        });
        upRes.pipe(res);
      },
    );
    upstream.on("timeout", () => {
      upstream.destroy(new Error("Upstream request timed out"));
    });
    upstream.on("error", (err) => {
      const code = (err as { code?: string }).code === "ERR_SRT_RESOLVED_ADDRESS_DENIED" ? 403 : 502;
      if (!res.headersSent) res.writeHead(code);
      if (!res.writableEnded) res.end(err.message);
    });
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    const xform = sentinels.createBodyTransform(canonHost);
    xform.on("error", (err) => {
      upstream.destroy(err);
    });
    req.pipe(xform).pipe(upstream);
  });
  server.on("connection", trackSocket);

  server.on("connect", (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    if (!verifyProxyAuth(req.headers["proxy-authorization"])) {
      clientSocket.write(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="sokami-sandbox"\r\n\r\n',
      );
      clientSocket.destroy();
      return;
    }
    const rawTarget = (req.url ?? "").trim();
    let hostPart = "";
    let portStr = "";
    if (rawTarget.startsWith("[")) {
      const closeBracket = rawTarget.indexOf("]");
      if (closeBracket === -1) {
        clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\nInvalid IPv6 CONNECT authority");
        clientSocket.destroy();
        return;
      }
      hostPart = rawTarget.slice(1, closeBracket);
      const rest = rawTarget.slice(closeBracket + 1);
      if (rest !== "" && !rest.startsWith(":")) {
        clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\nInvalid IPv6 CONNECT port");
        clientSocket.destroy();
        return;
      }
      portStr = rest.startsWith(":") ? rest.slice(1) : "443";
    } else {
      const firstColon = rawTarget.indexOf(":");
      const lastColon = rawTarget.lastIndexOf(":");
      if (firstColon !== lastColon) {
        clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\nUnbracketed IPv6 CONNECT authority");
        clientSocket.destroy();
        return;
      }
      hostPart = lastColon > 0 ? rawTarget.slice(0, lastColon) : rawTarget;
      portStr = lastColon > 0 ? rawTarget.slice(lastColon + 1) : "443";
    }
    const validPortStr = /^\d{1,5}$/u.test(portStr);
    const portNum = validPortStr ? Number(portStr) : Number.NaN;
    const verdict = isHostAllowedByPolicy(hostPart, policy);
    if (!verdict.ok || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      clientSocket.write(`HTTP/1.1 403 Forbidden\r\n\r\n${verdict.ok ? "Invalid port" : verdict.reason}`);
      clientSocket.destroy();
      return;
    }
    const canonHost = canonicalizeProxyHost(hostPart) ?? hostPart;
    let established = false;
    trackSocket(clientSocket);
    const upstream = netConnect({ host: canonHost, port: portNum, lookup: pinnedLookup, timeout: 30_000 }, () => {
      established = true;
      // Clear connect timeout once the tunnel is established so idle TLS/SSE/WebSocket streams are never killed.
      upstream.setTimeout(0);
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    trackSocket(upstream);
    upstream.on("timeout", () => {
      if (!established) {
        upstream.destroy(new Error("Upstream CONNECT timed out"));
      }
    });
    upstream.on("error", (err) => {
      if (!clientSocket.destroyed) {
        if (!established) {
          const status =
            (err as { code?: string }).code === "ERR_SRT_RESOLVED_ADDRESS_DENIED" ? "403 Forbidden" : "502 Bad Gateway";
          clientSocket.write(`HTTP/1.1 ${status}\r\n\r\n${err.message}`);
        }
        clientSocket.destroy();
      }
    });
    upstream.on("close", () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    clientSocket.on("error", () => upstream.destroy());
    clientSocket.on("close", () => {
      if (!upstream.destroyed) upstream.destroy();
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });
  server.unref();

  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;

  return {
    port,
    token,
    sentinels,
    proxyEnv(sessionLabel: string): Record<string, string> {
      const safeLabel = sessionLabel.replace(/[^a-zA-Z0-9_-]/gu, "").slice(0, 24) || "ses";
      const proxyUrl = `http://srt.${safeLabel}:${token}@127.0.0.1:${port}`;
      return {
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        ALL_PROXY: proxyUrl,
        all_proxy: proxyUrl,
        // Never bypass proxy for RFC1918 or 169.254.0.0/16 cloud metadata; only loopback itself skips proxying.
        NO_PROXY: "localhost,127.0.0.1,::1",
        GIT_CONFIG_PARAMETERS: "'http.proxyAuthMethod=basic'",
      };
    },
    close(): Promise<void> {
      return new Promise<void>((resolveClose) => {
        for (const sock of activeSockets) {
          sock.destroy();
        }
        activeSockets.clear();
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
    },
  };
}
