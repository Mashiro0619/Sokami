// Defense-in-depth SSRF validation: URL scheme/credential checks, DNS resolution, and IPv4/IPv6 private-range blocking.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface ResolvedAddress {
  readonly address: string;
  readonly family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly ResolvedAddress[]>;

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  const [a, b, c, d] = nums;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

function isFakeIpTunRange(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  return a === 198 && (b === 18 || b === 19);
}

function classifyIpv4(
  octets: [number, number, number, number],
  allowLocalhost: boolean,
  allowTunFakeIp = false,
): string | null {
  const [a, b] = octets;
  if (a === 0) return "unspecified/current network (0.0.0.0/8)";
  if (a === 127) return allowLocalhost ? null : "loopback address (127.0.0.0/8)";
  if (a === 10) return "private RFC1918 network (10.0.0.0/8)";
  if (a === 100 && b >= 64 && b <= 127) return "carrier-grade NAT range (100.64.0.0/10)";
  if (a === 169 && b === 254) return "link-local / cloud metadata range (169.254.0.0/16)";
  if (a === 172 && b >= 16 && b <= 31) return "private RFC1918 network (172.16.0.0/12)";
  if (a === 192 && b === 168) return "private RFC1918 network (192.168.0.0/16)";
  if (a === 192 && b === 0 && octets[2] === 0) return "IETF protocol assignment (192.0.0.0/24)";
  if (a === 192 && b === 0 && octets[2] === 2) return "TEST-NET-1 documentation range (192.0.2.0/24)";
  // RFC 2544 benchmarking range (`198.18.0.0/15`) is unrouted on the public internet and universally used by
  // local TUN proxy clients (Clash / Mihomo / Sing-box) as Fake-IP DNS answers for public domain names.
  if (isFakeIpTunRange(octets)) return allowTunFakeIp ? null : "benchmarking range (198.18.0.0/15)";
  if (a === 198 && b === 51 && octets[2] === 100) return "TEST-NET-2 documentation range (198.51.100.0/24)";
  if (a === 203 && b === 0 && octets[2] === 113) return "TEST-NET-3 documentation range (203.0.113.0/24)";
  if (a >= 224) return "multicast or reserved address (224.0.0.0/4+)";
  return null;
}

/** Expands an IPv6 string (including trailing dotted IPv4) into 8 16-bit hextets. */
function expandIpv6(raw: string): number[] | null {
  let ip = raw.toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);

  // Convert trailing embedded IPv4 (e.g. `::ffff:127.0.0.1`) to two hex groups.
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Octets(ip.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleParts = ip.split("::");
  if (doubleParts.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };

  if (doubleParts.length === 1) {
    const groups = parseGroups(doubleParts[0] ?? "");
    return groups !== null && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(doubleParts[0] ?? "");
  const right = parseGroups(doubleParts[1] ?? "");
  if (left === null || right === null) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...Array<number>(fill).fill(0), ...right];
}

/** Returns a blocking reason when `ip` is private/loopback/metadata/reserved, or `null` if public (or allowed localhost). */
export function isBlockedIpAddress(
  rawIp: string,
  allowLocalhost: boolean,
  options?: { allowTunFakeIp?: boolean },
): string | null {
  const allowTunFakeIp = options?.allowTunFakeIp === true;
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, "");
  if (cleaned.includes("%")) {
    return "zone-scoped IPv6 address";
  }
  const kind = isIP(cleaned);
  if (kind === 4) {
    const octets = parseIpv4Octets(cleaned);
    if (octets === null) return "malformed IPv4 address";
    return classifyIpv4(octets, allowLocalhost, allowTunFakeIp);
  }
  if (kind === 6) {
    const h = expandIpv6(cleaned);
    if (h === null || h.length !== 8) return "malformed IPv6 address";
    const h0 = h[0] ?? 0;
    const h1 = h[1] ?? 0;
    const h2 = h[2] ?? 0;
    const h3 = h[3] ?? 0;
    const h4 = h[4] ?? 0;
    const h5 = h[5] ?? 0;
    const h6 = h[6] ?? 0;
    const h7 = h[7] ?? 0;

    // `::` unspecified
    if (h.every((v) => v === 0)) return "unspecified IPv6 address (::)";
    // `::1` loopback
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 1) {
      return allowLocalhost ? null : "IPv6 loopback address (::1)";
    }
    // IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::0:0/96`, or IPv4-translated `::ffff:0:0:0/96`
    if (
      h0 === 0 &&
      h1 === 0 &&
      h2 === 0 &&
      h3 === 0 &&
      ((h4 === 0 && (h5 === 0xffff || h5 === 0)) || (h4 === 0xffff && h5 === 0))
    ) {
      const octets: [number, number, number, number] = [(h6 >> 8) & 0xff, h6 & 0xff, (h7 >> 8) & 0xff, h7 & 0xff];
      return classifyIpv4(octets, allowLocalhost);
    }
    // Discard-only prefix `100::/64`
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
      return "IPv6 discard-only range (100::/64)";
    }
    // NAT64 well-known prefix `64:ff9b::/96`
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      const octets: [number, number, number, number] = [(h6 >> 8) & 0xff, h6 & 0xff, (h7 >> 8) & 0xff, h7 & 0xff];
      return classifyIpv4(octets, allowLocalhost);
    }
    // Local-Use NAT64 prefix `64:ff9b:1::/48`
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) {
      return "IPv6 local-use NAT64 range (64:ff9b:1::/48)";
    }
    // Teredo `2001::/32`
    if (h0 === 0x2001 && h1 === 0) {
      return "IPv6 Teredo tunnel range (2001::/32)";
    }
    // Benchmarking `2001:2::/48`
    if (h0 === 0x2001 && h1 === 0x0002 && h2 === 0) {
      return "IPv6 benchmarking range (2001:2::/48)";
    }
    // Documentation `2001:db8::/32`
    if (h0 === 0x2001 && h1 === 0x0db8) {
      return "IPv6 documentation range (2001:db8::/32)";
    }
    // 6to4 `2002::/16` (deprecated transition tunnel embedding IPv4 in h1:h2)
    if (h0 === 0x2002) {
      return "IPv6 6to4 tunnel range (2002::/16)";
    }
    // Unique local address `fc00::/7`
    if ((h0 & 0xfe00) === 0xfc00) return "IPv6 unique local address (fc00::/7)";
    // Link-local `fe80::/10`
    if ((h0 & 0xffc0) === 0xfe80) return "IPv6 link-local address (fe80::/10)";
    // Deprecated site-local `fec0::/10`
    if ((h0 & 0xffc0) === 0xfec0) return "IPv6 deprecated site-local address (fec0::/10)";
    // Multicast `ff00::/8`
    if ((h0 & 0xff00) === 0xff00) return "IPv6 multicast address (ff00::/8)";
    return null;
  }
  return "unrecognized IP address format";
}

const defaultLookup: DnsLookupFn = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({ address: entry.address, family: entry.family }));
};

/** Validates URL syntax, scheme, absence of embedded credentials, literal IP blocks, and localhost policy without DNS. */
export function validateUrlSyntaxAndHost(rawUrl: string, options: { allowLocalhost: boolean }): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}"; only http: and https: are allowed`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("URLs with embedded credentials (user:pass@) are blocked");
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (host === "") {
    throw new Error("URL hostname is empty");
  }

  // Literal IP addresses are ALWAYS checked strictly (including `198.18.0.0/15`).
  if (isIP(host) !== 0) {
    const blocked = isBlockedIpAddress(host, options.allowLocalhost);
    if (blocked !== null) {
      throw new Error(`Blocked fetch to ${host}: ${blocked}`);
    }
    return parsed;
  }

  const lower = host.toLowerCase().replace(/\.+$/, "");
  if (lower === "metadata.google.internal" || lower === "metadata.goog" || lower.endsWith(".internal")) {
    throw new Error(`Blocked fetch to internal/metadata host "${host}"`);
  }
  if (
    !options.allowLocalhost &&
    (lower === "localhost" ||
      lower.endsWith(".localhost") ||
      lower === "localhost.localdomain" ||
      lower === "ip6-localhost" ||
      lower === "ip6-loopback")
  ) {
    throw new Error(`Blocked fetch to local host "${host}" (enable tool-web.allowLocalhost to permit)`);
  }
  return parsed;
}

/** Parses, validates, and resolves a target URL against SSRF rules. Throws on any violation. */
export async function validateAndResolveUrl(
  rawUrl: string,
  options: { allowLocalhost: boolean; lookup?: DnsLookupFn; allowTunFakeIp?: boolean },
): Promise<{ url: URL; addresses: readonly ResolvedAddress[] }> {
  const parsed = validateUrlSyntaxAndHost(rawUrl, { allowLocalhost: options.allowLocalhost });
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) {
    return { url: parsed, addresses: [{ address: host, family: isIP(host) }] };
  }

  const lookupFn = options.lookup ?? defaultLookup;
  let resolved: readonly ResolvedAddress[];
  try {
    resolved = await lookupFn(host);
  } catch (error) {
    throw new Error(`DNS lookup failed for "${host}": ${error instanceof Error ? error.message : String(error)}`);
  }
  if (resolved.length === 0) {
    throw new Error(`DNS lookup returned no addresses for "${host}"`);
  }
  const allowTunFakeIp = options.allowTunFakeIp ?? false;
  for (const addr of resolved) {
    const blocked = isBlockedIpAddress(addr.address, options.allowLocalhost, { allowTunFakeIp });
    if (blocked !== null) {
      throw new Error(`Blocked fetch to "${host}" (resolved to ${addr.address}: ${blocked})`);
    }
  }
  return { url: parsed, addresses: resolved };
}
