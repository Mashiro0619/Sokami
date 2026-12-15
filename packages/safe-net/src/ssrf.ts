// SSRF IP/hostname classification and pinned-IP HTTP(S) transport (anti DNS-rebinding TOCTOU).

import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { stripBrackets, toNodeHeaders, toWebHeaders } from "./proxy.ts";

export type IpClass = "public" | "loopback" | "private" | "metadata" | "cgnat" | "tun_fake_ip" | "reserved";

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;

const METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

const LOCALHOST_HOSTNAMES = new Set(["localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"]);

export function isMetadataOrInternalHostname(rawHost: string): boolean {
  const bare = stripBrackets(rawHost).trim().toLowerCase().replace(/\.+$/u, "");
  return METADATA_HOSTNAMES.has(bare) || bare.endsWith(".internal") || bare.endsWith(".local");
}

export function isLocalhostHostname(rawHost: string): boolean {
  const bare = stripBrackets(rawHost).trim().toLowerCase().replace(/\.+$/u, "");
  return LOCALHOST_HOSTNAMES.has(bare) || bare.endsWith(".localhost");
}

function classifyIpv4Octets(a: number, b: number, c: number, d: number): IpClass {
  if (a === 127) return "loopback";
  if (a === 169 && b === 254) return "metadata";
  if (a === 100 && b === 100 && c === 100 && d === 200) return "metadata"; // Alibaba Cloud metadata
  if (a === 192 && b === 0 && c === 0 && d === 192) return "metadata"; // Oracle Cloud metadata
  if (a === 168 && b === 63 && c === 129 && d === 16) return "metadata"; // Azure WireServer / IMDS
  if (a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "cgnat";
  if (a === 198 && (b === 18 || b === 19)) return "tun_fake_ip";
  if (a === 0 || a >= 224) return "reserved";
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return "reserved";
  if (a === 198 && b === 51 && c === 100) return "reserved";
  if (a === 203 && b === 0 && c === 113) return "reserved";
  return "public";
}

function expandIpv6Hextets(raw: string): number[] | null {
  let addr = raw.split("%")[0] ?? raw;
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.includes(".")) {
    const octets = addr
      .slice(lastColon + 1)
      .split(".")
      .map(Number);
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const hi = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
    const lo = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
    addr = `${addr.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter((s) => s !== "") : [];
  const right = halves[1] ? halves[1].split(":").filter((s) => s !== "") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const full = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  if (full.length !== 8) return null;
  const nums: number[] = [];
  for (const part of full) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
    nums.push(Number.parseInt(part, 16));
  }
  return nums;
}

/** Classifies an IPv4 or IPv6 address literal (unwrapping IPv4-mapped, NAT64, 6to4, and Teredo encodings). */
export function classifyIpAddress(rawIp: string): IpClass {
  const bare = stripBrackets(rawIp).trim().toLowerCase().split("%")[0] ?? "";
  const version = isIP(bare);
  if (version === 4) {
    const octets = bare.split(".").map(Number);
    if (octets.length !== 4) return "reserved";
    return classifyIpv4Octets(octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0);
  }
  if (version !== 6) return "reserved";

  const h = expandIpv6Hextets(bare);
  if (h === null) return "reserved";
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, h6 = 0, h7 = 0] = h;

  // :: (unspecified) and ::1 (loopback)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0) {
    if (h7 === 0) return "reserved";
    if (h7 === 1) return "loopback";
  }
  // ::ffff:0:0/96 (IPv4-mapped) and ::ffff:0:0:0/96 (IPv4-translated)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && ((h4 === 0 && h5 === 0xffff) || (h4 === 0xffff && h5 === 0))) {
    return classifyIpv4Octets((h6 >> 8) & 0xff, h6 & 0xff, (h7 >> 8) & 0xff, h7 & 0xff);
  }
  // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64)
  if (h0 === 0x0064 && h1 === 0xff9b && (h2 === 0 || h2 === 1)) {
    return classifyIpv4Octets((h6 >> 8) & 0xff, h6 & 0xff, (h7 >> 8) & 0xff, h7 & 0xff);
  }
  // 2002::/16 (6to4 embeds IPv4 in h1:h2)
  if (h0 === 0x2002) {
    return classifyIpv4Octets((h1 >> 8) & 0xff, h1 & 0xff, (h2 >> 8) & 0xff, h2 & 0xff);
  }
  // 2001:0000::/32 (Teredo embeds XOR'd IPv4 in h6:h7)
  if (h0 === 0x2001 && h1 === 0x0000) {
    return classifyIpv4Octets(
      ((h6 >> 8) & 0xff) ^ 0xff,
      (h6 & 0xff) ^ 0xff,
      ((h7 >> 8) & 0xff) ^ 0xff,
      (h7 & 0xff) ^ 0xff,
    );
  }
  // fe80::/10 link-local & fec0::/10 deprecated site-local
  if ((h0 & 0xffc0) === 0xfe80) return "metadata";
  if ((h0 & 0xffc0) === 0xfec0) return "private";
  // fc00::/7 Unique Local Address (ULA)
  if ((h0 & 0xfe00) === 0xfc00) return "private";
  // ff00::/8 multicast, 100::/64 discard, 2001:db8::/32 documentation
  if ((h0 & 0xff00) === 0xff00) return "reserved";
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return "reserved";
  if (h0 === 0x2001 && h1 === 0x0db8) return "reserved";
  return "public";
}

export function createPinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  return ((
    _hostname: string,
    optsOrCb: unknown,
    maybeCb?: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void,
  ) => {
    const cb = typeof optsOrCb === "function" ? (optsOrCb as typeof maybeCb) : maybeCb;
    if (cb === undefined) return;
    const opts =
      typeof optsOrCb === "object" && optsOrCb !== null ? (optsOrCb as { all?: boolean; family?: number }) : {};
    const filtered =
      opts.family === 4 || opts.family === 6 ? addresses.filter((a) => a.family === opts.family) : addresses;
    const list = filtered.length > 0 ? filtered : addresses;
    if (opts.all === true) {
      cb(
        null,
        list.map((a) => ({ address: a.address, family: a.family })),
      );
      return;
    }
    const first = list[0];
    if (first === undefined) {
      cb(new Error("No validated IP address available"), "", 4);
      return;
    }
    cb(null, first.address, first.family);
  }) as LookupFunction;
}

/**
 * Performs a single direct HTTP(S) request pinned to `addresses` (zero second DNS lookup),
 * returning a standard Fetch `Response` with streaming body and RFC 6066-compliant TLS SNI.
 */
export async function performPinnedFetch(
  target: URL,
  addresses: readonly ResolvedAddress[],
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(target.href, init);
  const signal = init?.signal ?? request.signal;
  if (signal.aborted) throw signal.reason ?? new DOMException("This operation was aborted", "AbortError");

  const method = request.method;
  const headers = toNodeHeaders(request.headers);
  const hasBody = method !== "GET" && method !== "HEAD" && request.body !== null;
  const bodyBuffer = hasBody ? Buffer.from(await request.arrayBuffer()) : undefined;
  if (bodyBuffer !== undefined && !("content-length" in headers)) {
    headers["content-length"] = String(bodyBuffer.length);
  }

  const bareHost = stripBrackets(target.hostname);
  const isHttps = target.protocol === "https:";
  const mod = isHttps ? https : http;

  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = mod.request(
      target,
      {
        agent: false,
        method,
        headers: { ...headers, host: target.host },
        lookup: createPinnedLookup(addresses),
        // RFC 6066 §3 forbids IP literals in TLS SNI `servername`.
        ...(isHttps && isIP(bareHost) === 0 ? { servername: bareHost } : {}),
        signal,
      },
      (res) => {
        if (settled) return;
        settled = true;
        const status = res.statusCode ?? 500;
        const resHeaders = toWebHeaders(res.headers);
        const noBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
        const body = noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
        const onAbort = (): void => {
          res.destroy();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        res.once("close", () => signal.removeEventListener("abort", onAbort));
        resolve(new Response(body, { status, statusText: res.statusMessage ?? "", headers: resHeaders }));
      },
    );
    req.once("error", fail);
    if (bodyBuffer !== undefined) req.write(bodyBuffer);
    req.end();
  });
}
