// Pure Markdown fence segmenter & artifact/SVG sandbox builders for `apps/web`.
// Zero DOM dependency so Node unit tests verify every security boundary.

export type RichFenceKind = "mermaid" | "html" | "svg" | "spec";

export type MarkdownSegment =
  | { readonly kind: "markdown"; readonly text: string }
  | {
      readonly kind: "rich";
      readonly fenceKind: RichFenceKind;
      readonly lang: string;
      readonly metastring: string;
      readonly code: string;
      readonly incomplete: boolean;
    };

const WEB_SVG_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const WEB_HTML_OFFLINE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const WEB_HTML_STATIC_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

export const WEB_SPEC_MAX_RAW_CHARS = 128 * 1024;
export const WEB_SPEC_MAX_ELEMENTS = 200;
export const WEB_SPEC_MAX_DEPTH = 20;
export const WEB_SPEC_MAX_PATCH_LINES = 1000;
export const WEB_SPEC_MAX_TABLE_COLS = 50;
export const WEB_SPEC_MAX_TABLE_ROWS = 200;
export const WEB_SPEC_MAX_LIST_ITEMS = 200;
export const WEB_SPEC_MAX_TABS = 50;
export const WEB_SPEC_MAX_TOTAL_CELLS = 2_000;
const SPEC_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);

/** Pure deterministic 64-bit dual FNV-1a content hash for React iframe keys (zero render-phase ref mutation). */
export function hashWebArtifactContent(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}-${text.length}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hasForbiddenSpecKey(rec: Record<string, unknown>): boolean {
  for (const k of Object.keys(rec)) {
    if (SPEC_FORBIDDEN_KEYS.has(k)) return true;
  }
  return false;
}

/**
 * Measures the DOM cell/item cost of a single Web GenUI element and returns `null` if any per-component array cap is exceeded.
 */
export function measureWebSpecElementUnits(el: Record<string, unknown>): number | null {
  const props = isPlainObject(el.props) ? el.props : undefined;
  if (props === undefined) return 0;
  switch (el.type) {
    case "Table": {
      let units = 0;
      if (props.columns !== undefined) {
        if (!Array.isArray(props.columns) || props.columns.length > WEB_SPEC_MAX_TABLE_COLS) return null;
        units += props.columns.length;
      }
      if (props.rows !== undefined) {
        if (!Array.isArray(props.rows) || props.rows.length > WEB_SPEC_MAX_TABLE_ROWS) return null;
        for (const row of props.rows) {
          const cellCount = Array.isArray(row) ? row.length : isPlainObject(row) ? Object.keys(row).length : 1;
          if (cellCount > WEB_SPEC_MAX_TABLE_COLS) return null;
          units += Math.max(1, cellCount);
          if (units > WEB_SPEC_MAX_TOTAL_CELLS) return null;
        }
      }
      return units;
    }
    case "List": {
      if (props.items !== undefined) {
        if (!Array.isArray(props.items) || props.items.length > WEB_SPEC_MAX_LIST_ITEMS) return null;
        return props.items.length;
      }
      return 0;
    }
    case "Tabs": {
      if (props.tabs !== undefined) {
        if (!Array.isArray(props.tabs) || props.tabs.length > WEB_SPEC_MAX_TABS) return null;
        return props.tabs.length * 2;
      }
      return 0;
    }
    default:
      return 0;
  }
}

/**
 * Validates a flat GenUI `Spec` object while strictly enforcing total expanded tree size
 * (`<= WEB_SPEC_MAX_ELEMENTS`) AND cumulative table/list/tabs cell budget (`<= WEB_SPEC_MAX_TOTAL_CELLS`)
 * so diamond DAGs or DAG-reused heavy leaves cannot cause DOM amplification DoS.
 */
export function isValidWebSpecShape(candidate: unknown): boolean {
  if (!isPlainObject(candidate) || hasForbiddenSpecKey(candidate)) return false;
  const root = candidate.root;
  if (typeof root !== "string" || root.trim() === "" || SPEC_FORBIDDEN_KEYS.has(root)) return false;
  const elements = candidate.elements;
  if (!isPlainObject(elements) || hasForbiddenSpecKey(elements)) return false;
  const keys = Object.keys(elements);
  if (keys.length === 0 || keys.length > WEB_SPEC_MAX_ELEMENTS || !Object.hasOwn(elements, root)) return false;

  const edges = new Map<string, readonly string[]>();
  const unitCosts = new Map<string, number>();
  for (const k of keys) {
    const el = elements[k];
    if (!isPlainObject(el) || hasForbiddenSpecKey(el)) return false;
    if (typeof el.type !== "string" || el.type.trim() === "" || SPEC_FORBIDDEN_KEYS.has(el.type)) return false;
    if (el.repeat !== undefined) return false;
    if (el.props !== undefined && (!isPlainObject(el.props) || hasForbiddenSpecKey(el.props))) return false;
    const units = measureWebSpecElementUnits(el);
    if (units === null) return false;
    const cids: string[] = [];
    if (el.children !== undefined) {
      if (!Array.isArray(el.children) || el.children.length > WEB_SPEC_MAX_ELEMENTS) return false;
      for (const cid of el.children) {
        if (typeof cid !== "string" || cid.trim() === "" || SPEC_FORBIDDEN_KEYS.has(cid)) return false;
        cids.push(cid);
      }
    }
    edges.set(k, cids);
    unitCosts.set(k, units);
  }

  const visiting = new Set<string>();
  const expanded = { count: 0, cells: 0 };
  const dfs = (id: string, depth: number): boolean => {
    if (depth > WEB_SPEC_MAX_DEPTH || visiting.has(id)) return false;
    expanded.count += 1;
    if (expanded.count > WEB_SPEC_MAX_ELEMENTS) return false;
    expanded.cells += unitCosts.get(id) ?? 0;
    if (expanded.cells > WEB_SPEC_MAX_TOTAL_CELLS) return false;
    if (!Object.hasOwn(elements, id)) return true;
    visiting.add(id);
    for (const cid of edges.get(id) ?? []) {
      if (!dfs(cid, depth + 1)) return false;
    }
    visiting.delete(id);
    return true;
  };
  return dfs(root, 0);
}

const HTML_DOC_HINT_RE = /<!doctype\s+html|<html[\s>]|<style[\s>]|<script[\s>]|<canvas[\s>]|<svg[\s>]/i;
const META_PREVIEW_HINT_RE = /(?:^|\s)(?:artifact|preview|interactive)(?:$|\s|=)/i;
const LEADING_DOCTYPE_RE = /^\uFEFF?\s*(?:<!doctype\s+[^>]*>\s*)?/i;

const FORBIDDEN_SVG_TAG =
  "(?:[a-z_][\\w.-]*:)?(?:script|foreignObject|iframe|object|embed|applet|handler|set|animate(?:Motion|Transform)?)";
const FORBIDDEN_SVG_PAIR_RE = new RegExp(`<(${FORBIDDEN_SVG_TAG})\\b[\\s\\S]*?<\\/\\1\\b[^>]*>`, "gi");
const FORBIDDEN_SVG_OPEN_OR_CLOSE_RE = new RegExp(`<\\/?${FORBIDDEN_SVG_TAG}\\b[^>]*(?:\\/)?>`, "gi");
const SVG_EVENT_HANDLER_RE = /([\s/"'])on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi;
const SVG_HREF_ATTR_RE = /((?:^|[\s/"'])(?:[a-z_][\w.-]*:)?href\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);?/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
}

function isSafeSvgHref(raw: string): boolean {
  const decoded = decodeBasicEntities(raw);
  const compact = Array.from(decoded, (ch) => (ch.charCodeAt(0) <= 0x20 ? "" : ch))
    .join("")
    .toLowerCase();
  return compact === "" || compact.startsWith("#") || compact.startsWith("https://") || compact.startsWith("http://");
}

/** Iteratively strips active script vectors from raw SVG text (defense-in-depth alongside CSP + XML DOM sanitizer). */
export function stripUnsafeWebSvgMarkup(rawSvg: string): string {
  let current = rawSvg;
  for (let pass = 0; pass < 6; pass += 1) {
    const next = current
      .replace(FORBIDDEN_SVG_PAIR_RE, "")
      .replace(FORBIDDEN_SVG_OPEN_OR_CLOSE_RE, "")
      .replace(SVG_EVENT_HANDLER_RE, "$1")
      .replace(SVG_HREF_ATTR_RE, (full, prefix: string, dq?: string, sq?: string, uq?: string) => {
        const val = dq ?? sq ?? uq ?? "";
        return isSafeSvgHref(val) ? full : `${prefix}""`;
      });
    if (next === current) break;
    current = next;
  }
  return current;
}

/** Whether a completed HTML/SVG fence should default directly to preview mode instead of raw source. */
export function shouldAutoPreviewWebArtifact(kind: "html" | "svg", code: string, metastring?: string): boolean {
  const trimmed = code.trim();
  if (trimmed === "") return false;
  if (kind === "svg") return /<svg[\s>]/i.test(trimmed);
  if (metastring !== undefined && META_PREVIEW_HINT_RE.test(metastring)) return true;
  return HTML_DOC_HINT_RE.test(trimmed);
}

/** Wraps raw HTML or SVG in a strictly sandboxed document with an unconditionally prepended zero-network CSP `<meta>`. */
export function buildWebArtifactSrcDoc(
  kind: "html" | "svg",
  code: string,
  dark: boolean,
  options?: { readonly allowScripts?: boolean },
): string {
  const bg = dark ? "#0a0a0a" : "#ffffff";
  const fg = dark ? "#fafafa" : "#0a0a0a";
  const colorScheme = dark ? "dark" : "light";

  if (kind === "svg") {
    const safeSvg = stripUnsafeWebSvgMarkup(code);
    return (
      `<!doctype html><html><head><meta charset="utf-8">` +
      `<meta http-equiv="Content-Security-Policy" content="${WEB_SVG_CSP}">` +
      `<meta name="referrer" content="no-referrer">` +
      `<meta name="color-scheme" content="${colorScheme}">` +
      `<style>html,body{margin:0;padding:12px;width:100%;min-height:100%;box-sizing:border-box;display:flex;justify-content:center;align-items:center;background:${bg};color:${fg};}svg{max-width:100%;height:auto;display:block;}</style>` +
      `</head><body>${safeSvg}</body></html>`
    );
  }

  const csp = options?.allowScripts === false ? WEB_HTML_STATIC_CSP : WEB_HTML_OFFLINE_CSP;
  const securityHead =
    `<meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<meta name="referrer" content="no-referrer">` +
    `<meta name="color-scheme" content="${colorScheme}">` +
    `<style>:root{color-scheme:${colorScheme};}body{margin:0;background:${bg};color:${fg};font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei UI",sans-serif;}</style>`;
  const bodyOrFull = code.replace(LEADING_DOCTYPE_RE, "");
  return `<!doctype html><head>${securityHead}</head>${bodyOrFull}`;
}

function classifyRichLang(rawInfo: string): RichFenceKind | null {
  const lang = (rawInfo.trim().split(/\s+/)[0] ?? "").toLowerCase();
  if (lang === "mermaid") return "mermaid";
  if (lang === "html" || lang === "htm") return "html";
  if (lang === "svg") return "svg";
  if (lang === "spec" || lang === "json-render" || lang === "genui") return "spec";
  return null;
}

/** Splits Markdown text into alternating standard Markdown chunks and rich interactive fence blocks. */
export function splitRichMarkdownSegments(markdown: string): readonly MarkdownSegment[] {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const segments: MarkdownSegment[] = [];
  let mdBuf: string[] = [];

  const flushMd = (): void => {
    if (mdBuf.length === 0) return;
    const text = mdBuf.join("\n");
    if (text.trim() !== "") segments.push({ kind: "markdown", text });
    mdBuf = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (openMatch === null) {
      mdBuf.push(line);
      i += 1;
      continue;
    }

    const fence = openMatch[1] ?? "```";
    const info = openMatch[2] ?? "";
    const fenceChar = fence[0] ?? "`";
    // CommonMark §4.5: backtick code fence info strings cannot contain backticks (inline code spans).
    if (fenceChar === "`" && info.includes("`")) {
      mdBuf.push(line);
      i += 1;
      continue;
    }
    const richKind = classifyRichLang(info);
    const fenceLen = fence.length;
    const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);

    if (richKind === null) {
      // Standard code fence: pass through verbatim to `renderSafeMarkdown`.
      mdBuf.push(line);
      i += 1;
      while (i < lines.length) {
        const inner = lines[i] ?? "";
        mdBuf.push(inner);
        i += 1;
        if (closeRe.test(inner)) break;
      }
      continue;
    }

    flushMd();
    const codeLines: string[] = [];
    let closed = false;
    i += 1;
    while (i < lines.length) {
      const inner = lines[i] ?? "";
      i += 1;
      if (closeRe.test(inner)) {
        closed = true;
        break;
      }
      codeLines.push(inner);
    }
    const trimmedInfo = info.trim();
    const firstSpace = trimmedInfo.search(/\s/);
    const lang = (firstSpace === -1 ? trimmedInfo : trimmedInfo.slice(0, firstSpace)).toLowerCase() || richKind;
    const metastring = firstSpace === -1 ? "" : trimmedInfo.slice(firstSpace).trim();
    segments.push({
      kind: "rich",
      fenceKind: richKind,
      lang,
      metastring,
      code: codeLines.join("\n"),
      incomplete: !closed,
    });
  }

  flushMd();
  return segments;
}
