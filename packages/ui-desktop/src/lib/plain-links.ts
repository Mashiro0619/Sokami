// Which link addresses Markdown renders as clickable links, and the rehype plugin that turns every other link into plain text.

/** The part of a hast node the plugin reads and rewrites. */
export interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** Maximum URL length accepted by Electron main-process `openExternal` IPC validation. */
export const MAX_WEB_URL_LENGTH = 2048;

const SENSITIVE_QUERY_KEY_RE =
  /^(?:api[_-]?key|key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|authorization|bearer|jwt|secret|client[_-]?secret|password|passwd|pwd|credential|session|session[_-]?id|sig|signature|x-amz-(?:signature|security-token|credential)|x-goog-(?:signature|credential))$/i;

/** Whether the address is one the system browser is asked to open: `http:` and `https:` only. */
export function isWebUrl(href: string): boolean {
  if (!URL.canParse(href)) return false;
  const { protocol } = new URL(href);
  return protocol === "http:" || protocol === "https:";
}

/** Whether the address can safely be opened via Electron main-process `openExternal` (no credentials, <= 2048 chars). */
export function isSafeExternalWebUrl(href: string): boolean {
  if (href.length === 0 || href.length > MAX_WEB_URL_LENGTH || !URL.canParse(href)) return false;
  const parsed = new URL(href);
  return (
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.hostname !== ""
  );
}

/**
 * Canonicalizes an `http(s)` URL for deduplication and inline citation matching:
 * rejects credential-bearing URLs, strips `#hash`, normalizes leading `www.`, and trims
 * trailing slashes from `pathname` only (never mutating `search` query values).
 */
export function normalizeCitationUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.hostname === "" || parsed.username !== "" || parsed.password !== "") return null;
    parsed.hash = "";
    parsed.hostname = parsed.hostname.replace(/^www\./i, "");
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    parsed.pathname = cleanPath === "" ? "/" : cleanPath;
    const out = parsed.toString();
    return cleanPath === "" && parsed.search === "" && out.endsWith("/") ? out.slice(0, -1) : out;
  } catch {
    return null;
  }
}

/** Formats an `http(s)` URL for safe UI display by stripping credentials/hash and redacting sensitive query params. */
export function formatSafeDisplayUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    if (parsed.search !== "") {
      const redacted = new URLSearchParams();
      for (const [k, v] of parsed.searchParams.entries()) {
        redacted.append(k, SENSITIVE_QUERY_KEY_RE.test(k) ? "REDACTED" : v);
      }
      parsed.search = redacted.toString();
    }
    return parsed.toString();
  } catch {
    return raw;
  }
}

/** Whether the address stays inside the message: the references and back-references of footnotes. */
export function isInPageLink(href: string): boolean {
  return href.startsWith("#");
}

function rewrite(node: HastNode): void {
  if (node.type === "element" && node.tagName === "a") {
    const href = node.properties?.href;
    if (typeof href !== "string" || !(isWebUrl(href) || isInPageLink(href))) {
      // Only the link's text stays; the address is kept where pointing at the text shows it
      // (omitting Streamdown's internal incomplete-link placeholder during streaming).
      node.tagName = "span";
      node.properties =
        typeof href === "string" && href !== "" && !href.startsWith("streamdown:") ? { title: href } : {};
    }
  }
  for (const child of node.children ?? []) rewrite(child);
}

/**
 * A rehype plugin, placed before sanitizing: links that are neither web addresses nor in-page references
 * become a `span` with the address as its `title`. Left alone, the later steps replace some of them
 * (`file:`, custom protocols) by a notice in English and let others (`mailto:`) through as links.
 */
export function plainLinks(): (tree: HastNode) => void {
  return rewrite;
}
