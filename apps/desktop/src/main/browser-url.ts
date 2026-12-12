// Pure URL normalization, navigation/subresource security validation, and AX tree formatting for the built-in browser.
// Zero Electron imports so Node unit tests verify every security boundary directly.

import { isIP } from "node:net";

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "metadata.tencentyun.com",
  "metadata.nic.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);

export const MAX_BROWSER_URL_LENGTH = 8192;

const DISALLOWED_DATA_RESOURCE_TYPES = new Set(["mainFrame", "subFrame", "object", "script"]);

export type BrowserUrlRejectCode = "invalid" | "protocol" | "credentials" | "metadata";

export type BrowserUrlValidation =
  | { readonly ok: true; readonly url: string; readonly parsed: URL }
  | { readonly ok: false; readonly code: BrowserUrlRejectCode; readonly reason: string };

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isBlockedMetadataIpv4(a: number, b: number, c: number, d: number): boolean {
  // 169.254.0.0/16 — link-local including AWS/GCP/Azure IMDS (169.254.169.254) and ECS (169.254.170.2).
  if (a === 169 && b === 254) return true;
  // 100.100.100.200 — Alibaba Cloud metadata endpoint.
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  // 192.0.0.192 — Oracle Cloud metadata endpoint.
  if (a === 192 && b === 0 && c === 0 && d === 192) return true;
  // 168.63.129.16 — Azure WireServer / internal metadata & DNS endpoint.
  if (a === 168 && b === 63 && c === 129 && d === 16) return true;
  return false;
}

function parseDottedIpv4(host: string): readonly [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0] as number, nums[1] as number, nums[2] as number, nums[3] as number];
}

function expandIpv6(raw: string): number[] | null {
  if (raw === "" || raw.includes("%")) return null;
  const halves = raw.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] as string;
      if (tok.includes(".") && i === tokens.length - 1) {
        const v4 = parseDottedIpv4(tok);
        if (v4 === null) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0] as string);
  if (left === null) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1] as string);
  if (right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6Groups(groups: readonly number[]): boolean {
  const g0 = groups[0] as number;
  const g1 = groups[1] as number;
  const g2 = groups[2] as number;
  const g3 = groups[3] as number;
  const g4 = groups[4] as number;
  const g5 = groups[5] as number;
  const g6 = groups[6] as number;
  const g7 = groups[7] as number;

  // Link-local `fe80::/10` and deprecated site-local `fec0::/10`.
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
  // AWS IMDSv2 / VPC DNS / NTP IPv6 prefix `fd00:ec2::/32`.
  if (g0 === 0xfd00 && g1 === 0x0ec2) return true;
  // IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::0:0/96`, or IPv4-translated `::ffff:0:0:0/96`.
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    ((g4 === 0 && (g5 === 0xffff || g5 === 0)) || (g4 === 0xffff && g5 === 0))
  ) {
    return isBlockedMetadataIpv4((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
  }
  // NAT64 well-known prefix `64:ff9b::/96`.
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedMetadataIpv4((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
  }
  // Local-use NAT64 `64:ff9b:1::/48` (can embed metadata IPv4 at variable offset).
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
  // 6to4 `2002::/16` (embeds IPv4 in g1:g2).
  if (g0 === 0x2002) {
    return isBlockedMetadataIpv4((g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff);
  }
  // Teredo `2001::/32` (client IPv4 XOR 0xffffffff in g6:g7 — block whole transition range).
  if (g0 === 0x2001 && g1 === 0) return true;
  // ISATAP `(g4 & 0xfcff) === 0 && g5 === 0x5efe` (embeds IPv4 in g6:g7).
  if ((g4 & 0xfcff) === 0 && g5 === 0x5efe) {
    return isBlockedMetadataIpv4((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
  }
  return false;
}

/**
 * Checks whether an IPv4 or IPv6 literal (bracketed or unbracketed, e.g. from DNS `resolveHost` or `details.ip`)
 * targets a cloud metadata, link-local, or IPv4-embedding transition endpoint pointing at metadata.
 * Fails closed (`true`) on malformed bracketed or zone-scoped IPv6 addresses.
 */
export function isBlockedMetadataIp(rawIp: string): boolean {
  const trimmed = rawIp.trim().toLowerCase();
  if (trimmed === "") return false;
  const bracketed = trimmed.startsWith("[") && trimmed.endsWith("]");
  const cleaned = bracketed ? trimmed.slice(1, -1) : trimmed;
  if (cleaned.includes("%")) return true;
  const kind = isIP(cleaned);
  if (kind === 4) {
    const ipv4 = parseDottedIpv4(cleaned);
    return ipv4 === null ? true : isBlockedMetadataIpv4(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }
  if (kind === 6 || bracketed || cleaned.includes(":")) {
    const groups = expandIpv6(cleaned);
    if (groups === null || groups.length !== 8) return true;
    return isBlockedIpv6Groups(groups);
  }
  return false;
}

/** Returns true if a hostname (or IP literal) is a known cloud metadata / link-local endpoint or internal metadata name. */
export function isBlockedMetadataHost(rawHostname: string): boolean {
  const stripped = rawHostname.trim().toLowerCase().replace(/\.+$/u, "");
  if (stripped === "") return false;
  if (
    BLOCKED_METADATA_HOSTS.has(stripped) ||
    stripped.endsWith(".metadata.google.internal") ||
    stripped.endsWith(".metadata.goog") ||
    stripped.endsWith(".metadata.azure.internal")
  ) {
    return true;
  }
  return isBlockedMetadataIp(stripped);
}

function isPrivateOrLocalIpv4(a: number, b: number, c: number, d: number): boolean {
  if (isBlockedMetadataIpv4(a, b, c, d)) return true;
  // 0.0.0.0/8 ("this network"), 127.0.0.0/8 (loopback)
  if (a === 0 || a === 127) return true;
  // RFC1918: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // CGNAT / Shared Address Space 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) return true;
  // Multicast (224.0.0.0/4) & reserved/broadcast (240.0.0.0/4)
  if (a >= 224) return true;
  return false;
}

function isPrivateOrLocalIpv6Groups(groups: readonly number[]): boolean {
  if (isBlockedIpv6Groups(groups)) return true;
  const g0 = groups[0] as number;
  const g1 = groups[1] as number;
  const g2 = groups[2] as number;
  const g3 = groups[3] as number;
  const g4 = groups[4] as number;
  const g5 = groups[5] as number;
  const g6 = groups[6] as number;
  const g7 = groups[7] as number;

  // Unspecified `::` and loopback `::1`
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
    return true;
  }
  // Unique local addresses `fc00::/7` (fc00::/8, fd00::/8)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // Multicast `ff00::/8`
  if ((g0 & 0xff00) === 0xff00) return true;
  // IPv4-mapped/compatible/translated prefixes embedding private IPv4
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    ((g4 === 0 && (g5 === 0xffff || g5 === 0)) || (g4 === 0xffff && g5 === 0))
  ) {
    return isPrivateOrLocalIpv4((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
  }
  // NAT64 `64:ff9b::/96`
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateOrLocalIpv4((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
  }
  // 6to4 `2002::/16`
  if (g0 === 0x2002) {
    return isPrivateOrLocalIpv4((g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff);
  }
  // ISATAP
  if ((g4 & 0xfcff) === 0 && g5 === 0x5efe) {
    return isPrivateOrLocalIpv4((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
  }
  return false;
}

/** Checks whether an IPv4/IPv6 literal is loopback, RFC1918, ULA, CGNAT, link-local, multicast, or cloud metadata. */
export function isPrivateOrLocalIp(rawIp: string): boolean {
  const trimmed = rawIp.trim().toLowerCase();
  if (trimmed === "") return false;
  const bracketed = trimmed.startsWith("[") && trimmed.endsWith("]");
  const cleaned = bracketed ? trimmed.slice(1, -1) : trimmed;
  if (cleaned.includes("%")) return true;
  const kind = isIP(cleaned);
  if (kind === 4) {
    const ipv4 = parseDottedIpv4(cleaned);
    return ipv4 === null ? true : isPrivateOrLocalIpv4(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }
  if (kind === 6 || bracketed || cleaned.includes(":")) {
    const groups = expandIpv6(cleaned);
    if (groups === null || groups.length !== 8) return true;
    return isPrivateOrLocalIpv6Groups(groups);
  }
  return false;
}

/** Checks whether a hostname targets localhost, local/internal TLDs, cloud metadata, or any private/local IP literal. */
export function isPrivateOrLocalHostname(rawHostname: string): boolean {
  const stripped = rawHostname.trim().toLowerCase().replace(/\.+$/u, "");
  if (stripped === "") return true;
  if (
    stripped === "localhost" ||
    stripped.endsWith(".localhost") ||
    stripped.endsWith(".local") ||
    stripped.endsWith(".internal") ||
    stripped.endsWith(".home.arpa")
  ) {
    return true;
  }
  if (isBlockedMetadataHost(stripped)) return true;
  return isPrivateOrLocalIp(stripped);
}

/**
 * Returns `true` only when Electron `session.resolveProxy()` reports exclusively `DIRECT` entries
 * (so fallback lists like `"DIRECT; PROXY 127.0.0.1:7890"` are NOT treated as purely direct).
 */
export function isPureDirectProxyResult(rawProxy: string): boolean {
  const entries = rawProxy
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (entries.length === 0) return true;
  return entries.every((entry) => /^DIRECT$/iu.test(entry));
}

/** True when the hostname is an explicit IPv4/IPv6 literal (so no DNS lookup is required). */
export function isIpLiteralHost(rawHostname: string): boolean {
  const stripped = rawHostname.trim().replace(/^\[|\]$/gu, "");
  return isIP(stripped) !== 0;
}

/** True when a non-IP hostname must fail closed if DNS resolution errors out. */
export function isSensitiveInternalHostname(rawHostname: string): boolean {
  const stripped = rawHostname.trim().toLowerCase().replace(/\.+$/u, "");
  return stripped.endsWith(".internal") || stripped.endsWith(".goog") || stripped.includes("metadata");
}

/** Strips embedded username/password and caps length before recording URLs into diagnostics or logs. */
export function sanitizeDisplayUrl(rawUrl: string, maxLen = 500): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username !== "" || parsed.password !== "") {
      parsed.username = "";
      parsed.password = "";
      return parsed.href.slice(0, maxLen);
    }
    return rawUrl.slice(0, maxLen);
  } catch {
    return rawUrl.replace(/\/\/[^/@\s]+@/gu, "//[redacted]@").slice(0, maxLen);
  }
}

const LOCAL_HOST_RE =
  /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|[a-z0-9-]+\.localhost)(?::\d+)?(?:[/?#].*)?$/iu;
const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#].*)?$/u;
const DOMAIN_PORT_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+:\d+(?:[/?#].*)?$/iu;
const SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/iu;

/**
 * Normalizes user-entered address bar text into an explicit URL before validation.
 * Explicit schemes (including forbidden ones like `file:`) are preserved intact so `validateBrowserUrl` rejects them.
 */
export function normalizeBrowserInput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "about:blank") return "about:blank";
  if (LOCAL_HOST_RE.test(trimmed) || IPV4_HOST_RE.test(trimmed)) return `http://${trimmed}`;
  if (DOMAIN_PORT_RE.test(trimmed)) return `https://${trimmed}`;
  if (SCHEME_PREFIX_RE.test(trimmed)) return trimmed;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  return `https://${trimmed}`;
}

/** Strict top-level URL validation for the isolated built-in browser (`http:`, `https:`, and `about:blank` only). */
export function validateBrowserUrl(raw: string): BrowserUrlValidation {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_BROWSER_URL_LENGTH) {
    return { ok: false, code: "invalid", reason: "URL is empty or exceeds maximum length" };
  }
  if (hasControlChars(trimmed)) {
    return { ok: false, code: "invalid", reason: "URL contains control characters" };
  }
  if (trimmed === "about:blank") {
    return { ok: true, url: "about:blank", parsed: new URL("about:blank") };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: "invalid", reason: `Invalid URL: ${sanitizeDisplayUrl(trimmed, 120)}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      code: "protocol",
      reason: `Blocked protocol "${parsed.protocol}" (only http:, https:, and about:blank are allowed)`,
    };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      code: "credentials",
      reason: "URLs with embedded username or password are not allowed",
    };
  }
  if (parsed.hostname === "") {
    return { ok: false, code: "invalid", reason: "URL must include a hostname" };
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    return {
      ok: false,
      code: "metadata",
      reason: `Blocked cloud metadata / link-local host "${parsed.hostname}"`,
    };
  }
  return { ok: true, url: parsed.href, parsed };
}

/** Validates network requests inside `webRequest.onBeforeRequest` for the isolated browser partition. */
export function isAllowedBrowserRequest(rawUrl: string, resourceType: string): boolean {
  if (resourceType === "mainFrame") {
    return validateBrowserUrl(rawUrl).ok;
  }
  if (rawUrl === "about:blank" || rawUrl === "about:srcdoc") return true;
  if (rawUrl.startsWith("data:")) {
    return !DISALLOWED_DATA_RESOURCE_TYPES.has(resourceType);
  }
  if (rawUrl.length > MAX_BROWSER_URL_LENGTH || hasControlChars(rawUrl)) return false;
  if (rawUrl.startsWith("blob:")) {
    const inner = rawUrl.slice("blob:".length);
    if (inner === "null" || inner.startsWith("null/")) return true;
    return validateBrowserUrl(inner).ok;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== "http:" &&
    parsed.protocol !== "https:" &&
    parsed.protocol !== "ws:" &&
    parsed.protocol !== "wss:"
  ) {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") return false;
  return !isBlockedMetadataHost(parsed.hostname);
}

/** Subset of CDP `Accessibility.AXNode` used for compact model-facing tree output. */
export interface RawAxNode {
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly role?: { readonly value?: unknown };
  readonly name?: { readonly value?: unknown };
  readonly value?: { readonly value?: unknown };
  readonly properties?: readonly {
    readonly name: string;
    readonly value?: { readonly value?: unknown };
  }[];
  readonly childIds?: readonly string[];
}

const SKIP_WRAPPER_ROLES = new Set([
  "none",
  "generic",
  "GenericContainer",
  "InlineTextBox",
  "LayoutTable",
  "paragraph",
]);

function cleanInlineText(value: unknown, maxLen = 140): string {
  if (typeof value !== "string") return "";
  const compact = value.replace(/\s+/gu, " ").trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

/** Formats CDP `Accessibility.getFullAXTree` nodes into a compact indented text outline with recursive password redaction. */
export function formatCompactAxTree(
  nodes: readonly RawAxNode[],
  options: { readonly maxNodes?: number; readonly maxDepth?: number } = {},
): { readonly text: string; readonly count: number; readonly truncated: boolean } {
  const maxNodes = Math.max(10, Math.min(300, options.maxNodes ?? 120));
  const maxDepth = Math.max(2, Math.min(12, options.maxDepth ?? 8));
  if (nodes.length === 0) return { text: "", count: 0, truncated: false };

  const byId = new Map<string, RawAxNode>();
  const referenced = new Set<string>();
  for (const node of nodes) {
    byId.set(node.nodeId, node);
    if (node.childIds !== undefined) {
      for (const childId of node.childIds) referenced.add(childId);
    }
  }
  const roots = nodes.filter((node) => !referenced.has(node.nodeId));
  const startNodes = roots.length > 0 ? roots : [nodes[0] as RawAxNode];

  const lines: string[] = [];
  const visited = new Set<string>();
  let truncated = false;

  const visit = (node: RawAxNode, depth: number, inheritedProtected: boolean): void => {
    if (visited.has(node.nodeId)) return;
    visited.add(node.nodeId);
    if (lines.length >= maxNodes) {
      truncated = true;
      return;
    }
    const role = typeof node.role?.value === "string" ? node.role.value : "";
    const props = node.properties ?? [];
    const nodeProtected = inheritedProtected || props.some((p) => p.name === "protected" && p.value?.value === true);
    const rawName = cleanInlineText(node.name?.value);
    const rawVal = cleanInlineText(node.value?.value, 80);
    // Keep the accessible field label on the protected control itself, while redacting values & descendant StaticText.
    const name = inheritedProtected && rawName !== "" ? "[redacted]" : rawName;
    const val = nodeProtected && rawVal !== "" ? "[redacted]" : rawVal;
    const flags: string[] = [];
    for (const prop of props) {
      if (prop.name === "focused" && prop.value?.value === true) flags.push("focused");
      else if (prop.name === "disabled" && prop.value?.value === true) flags.push("disabled");
      else if (prop.name === "expanded" && typeof prop.value?.value === "boolean") {
        flags.push(prop.value.value ? "expanded" : "collapsed");
      } else if (prop.name === "checked" && (prop.value?.value === "true" || prop.value?.value === true)) {
        flags.push("checked");
      } else if (prop.name === "selected" && prop.value?.value === true) {
        flags.push("selected");
      } else if (prop.name === "level" && typeof prop.value?.value === "number") {
        flags.push(`level=${prop.value.value}`);
      }
    }

    const meaningful =
      node.ignored !== true &&
      role !== "" &&
      (!SKIP_WRAPPER_ROLES.has(role) || name !== "" || val !== "" || flags.length > 0);

    let nextDepth = depth;
    if (meaningful && role !== "InlineTextBox") {
      const indent = "  ".repeat(Math.min(depth, maxDepth));
      const parts = [`[${role}]`];
      if (name !== "") parts.push(JSON.stringify(name));
      if (val !== "" && val !== name) parts.push(`value=${JSON.stringify(val)}`);
      if (flags.length > 0) parts.push(`(${flags.join(", ")})`);
      lines.push(`${indent}${parts.join(" ")}`);
      nextDepth = depth + 1;
    }

    if (nextDepth > maxDepth || node.childIds === undefined) return;
    for (const childId of node.childIds) {
      if (lines.length >= maxNodes) {
        truncated = true;
        return;
      }
      const child = byId.get(childId);
      if (child !== undefined) visit(child, nextDepth, nodeProtected);
    }
  };

  for (const root of startNodes) {
    visit(root, 0, false);
    if (truncated) break;
  }

  return { text: lines.join("\n"), count: lines.length, truncated };
}

export type BrowserConsoleLevel = "error" | "warning" | "info" | "debug";

const CONSOLE_LEVEL_SEVERITY: Record<BrowserConsoleLevel, number> = {
  error: 0,
  warning: 1,
  info: 2,
  debug: 3,
};

/** Removes `Sokami/<ver>` and `Electron/<ver>` tokens from the default Chromium UA so modern web apps don't block the preview. */
export function sanitizeBrowserUserAgent(rawUa: string): string {
  return rawUa
    .replace(/\s+Sokami\/[^\s]+/gi, "")
    .replace(/\s+Electron\/[^\s]+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Filters console logs by cumulative severity threshold (`error` <= `warning` <= `info` <= `debug`). */
export function filterConsoleLogsByLevel<T extends { readonly level: BrowserConsoleLevel }>(
  logs: readonly T[],
  level: string | undefined,
): T[] {
  if (level !== "error" && level !== "warning" && level !== "info" && level !== "debug") {
    return [...logs];
  }
  const threshold = CONSOLE_LEVEL_SEVERITY[level];
  return logs.filter((entry) => CONSOLE_LEVEL_SEVERITY[entry.level] <= threshold);
}
