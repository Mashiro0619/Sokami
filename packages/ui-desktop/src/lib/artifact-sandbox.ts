// Pure helpers for strictly sandboxed HTML/SVG Artifact previews (opaque `null` origin & CSP)
// and secondary SVG sanitization. Zero DOM dependency so Node tests verify every boundary.

export type ArtifactKind = "html" | "svg";

export interface ArtifactDescriptor {
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly code: string;
}

export interface BuildArtifactSrcDocOptions {
  readonly kind: ArtifactKind;
  readonly code: string;
  /** Per-iframe random token validated against `postMessage` height reports (`e.source` + `e.origin === "null"`). */
  readonly token: string;
  /** Applied to the canvas wrapper background & color scheme (`"auto"` follows `dark`). */
  readonly canvasTheme?: "auto" | "light" | "dark";
  readonly dark: boolean;
  /** Default `false` (strict zero-network CSP). Only enabled when the user explicitly opts in on a workbench tab. */
  readonly allowExternal?: boolean;
  /** Whether to inject the height-reporting script (used for inline HTML previews; never injected for SVG). */
  readonly reportHeight?: boolean;
  /** Whether to inject the runtime error reporter script for HTML previews (defaults to `true`; never injected for SVG). */
  readonly reportErrors?: boolean;
}

/** Validated runtime error reported from an HTML Artifact sandbox via `postMessage`. */
export interface ArtifactRuntimeError {
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

const SVG_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const HTML_OFFLINE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const HTML_EXTERNAL_CSP =
  "default-src https: data: blob: 'unsafe-inline'; script-src https: 'unsafe-inline'; style-src https: 'unsafe-inline'; img-src https: data: blob:; font-src https: data:; media-src https: data: blob:; connect-src https:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const HTML_DOC_HINT_RE = /<!doctype\s+html|<html[\s>]|<style[\s>]|<script[\s>]|<canvas[\s>]|<svg[\s>]/i;
const META_PREVIEW_HINT_RE = /(?:^|\s)(?:artifact|preview|interactive)(?:$|\s|=)/i;
const HTML_TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;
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
  if (compact === "" || compact.startsWith("#")) return true;
  if (compact.startsWith("https://") || compact.startsWith("http://")) return true;
  return false;
}

/** Resolves a code fence language to an artifact kind, or `null` if not an HTML/SVG fence. */
export function artifactKindForLanguage(language: string): ArtifactKind | null {
  const lower = language.trim().toLowerCase();
  if (lower === "html" || lower === "htm") return "html";
  if (lower === "svg") return "svg";
  return null;
}

/** Whether a completed HTML/SVG fence should default directly to inline preview mode rather than raw source. */
export function shouldAutoPreviewArtifact(kind: ArtifactKind, code: string, metastring?: string): boolean {
  const trimmed = code.trim();
  if (trimmed === "") return false;
  if (kind === "svg") {
    return /<svg[\s>]/i.test(trimmed);
  }
  if (metastring !== undefined && META_PREVIEW_HINT_RE.test(metastring)) {
    return true;
  }
  return HTML_DOC_HINT_RE.test(trimmed);
}

/** Extracts a concise human-readable title for an HTML/SVG artifact (max 60 chars). */
export function resolveArtifactTitle(
  kind: ArtifactKind,
  code: string,
  metaTitle: string | undefined,
  fallback: string,
): string {
  if (metaTitle !== undefined && metaTitle.trim() !== "") {
    return metaTitle.trim().slice(0, 60);
  }
  if (kind === "html") {
    const match = HTML_TITLE_RE.exec(code);
    const raw = match?.[1]
      ?.replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (raw !== undefined && raw !== "") {
      return raw.slice(0, 60);
    }
  }
  return fallback;
}

/**
 * Iteratively strips active script vectors from raw SVG text (fixpoint defense-in-depth alongside
 * `sandbox=""`, `script-src 'none'`, and fail-closed DOM XML sanitization for inline Mermaid SVGs).
 */
export function stripUnsafeSvgMarkup(rawSvg: string): string {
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

/** Returns the exact `sandbox` attribute value for an artifact iframe (NEVER includes `allow-same-origin`). */
export function artifactIframeSandbox(kind: ArtifactKind): string {
  return kind === "svg" ? "" : "allow-scripts allow-forms";
}

/** Builds a safe, default-offline filename for downloading an artifact or Mermaid diagram. */
export function buildArtifactFilename(title: string, ext: "html" | "svg"): string {
  const withoutControl = Array.from(title.trim(), (ch) => (ch.charCodeAt(0) < 0x20 ? "-" : ch)).join("");
  const cleaned = withoutControl
    .replace(/[<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 48);
  const base = cleaned !== "" ? cleaned : ext === "svg" ? "diagram" : "artifact";
  const suffix = `.${ext}`;
  if (base.toLowerCase().endsWith(suffix)) {
    const stem = base.slice(0, -suffix.length).replace(/[.-]+$/g, "");
    return `${stem !== "" ? stem : ext === "svg" ? "diagram" : "artifact"}${suffix}`;
  }
  return `${base}${suffix}`;
}

function escapeAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
}

function buildErrorReporterScript(token: string): string {
  const serializedToken = JSON.stringify(token).replaceAll("<", "\\u003c");
  return `<script>(function(){var T=${serializedToken};var n=0;function send(m,l,c){if(n>=10)return;n+=1;try{parent.postMessage({type:"sokami:artifact-error",token:T,message:String(m||"Runtime error").slice(0,500),line:typeof l==="number"&&l>0?l:undefined,column:typeof c==="number"&&c>0?c:undefined},"*");}catch(_){}}window.addEventListener("error",function(e){send(e&&e.message||(e&&e.error&&e.error.message)||"Uncaught error",e&&e.lineno,e&&e.colno);});window.addEventListener("unhandledrejection",function(e){var r=e&&e.reason;send(r&&typeof r==="object"&&"message"in r?r.message:String(r||"Unhandled promise rejection"));});})();</script>`;
}

function buildHeightReporterScript(token: string): string {
  // Token serialized through JSON so arbitrary characters cannot break script syntax.
  const serializedToken = JSON.stringify(token).replaceAll("<", "\\u003c");
  return `<script>(function(){var T=${serializedToken};var last=0;function send(){try{var b=document.body;var e=document.documentElement;var h=Math.max(b?b.scrollHeight:0,e?e.scrollHeight:0,b?Math.ceil(b.getBoundingClientRect().height):0);if(h>0&&h!==last){last=h;parent.postMessage({type:"sokami:artifact-height",token:T,height:h},"*");}}catch(_){}}if(typeof ResizeObserver==="function"){try{var ro=new ResizeObserver(send);if(document.documentElement)ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}catch(_){}}window.addEventListener("load",send);setTimeout(send,60);setTimeout(send,250);send();})();</script>`;
}

/**
 * Wraps raw HTML or SVG in a self-contained document with an unconditionally prepended CSP `<meta>` tag.
 * Never regex-searches inside untrusted HTML (comments/attributes/RCDATA cannot misplace `<meta>` or `</body>`).
 * In Electron desktop, `sokami-artifact://` also sends the matching HTTP `Content-Security-Policy` response header.
 */
export function buildArtifactSrcDoc(options: BuildArtifactSrcDocOptions): string {
  const isDark = options.canvasTheme === "dark" ? true : options.canvasTheme === "light" ? false : options.dark;
  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const colorScheme = isDark ? "dark" : "light";

  if (options.kind === "svg") {
    const safeSvg = stripUnsafeSvgMarkup(options.code);
    return (
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
      `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(SVG_CSP)}">` +
      `<meta name="referrer" content="no-referrer">` +
      `<meta name="color-scheme" content="${colorScheme}">` +
      `<style>html,body{margin:0;padding:0;width:100%;height:100%;background:${bg};color:${fg};display:flex;align-items:center;justify-content:center;overflow:auto;}` +
      `svg{max-width:100%;max-height:100%;height:auto;display:block;}</style>` +
      `</head><body>${safeSvg}</body></html>`
    );
  }

  const csp = options.allowExternal === true ? HTML_EXTERNAL_CSP : HTML_OFFLINE_CSP;
  const securityHead =
    `<meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(csp)}">` +
    `<meta name="referrer" content="no-referrer">` +
    `<meta name="color-scheme" content="${colorScheme}">`;
  const baseStyle = `<style>:root{color-scheme:${colorScheme};}body{margin:0;background:${bg};color:${fg};font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei UI",sans-serif;}</style>`;
  const errorReporter = options.reportErrors !== false ? buildErrorReporterScript(options.token) : "";
  const reporter = options.reportHeight === true ? buildHeightReporterScript(options.token) : "";

  // Strip only an optional leading BOM + `<!doctype ...>` so HTML5 parses `securityHead` strictly inside `<head>`
  // before ANY user markup (`<base>`, `<div>`, comments, RCDATA, etc.) can run or close `<head>`.
  const bodyOrFull = options.code.replace(LEADING_DOCTYPE_RE, "");
  return `<!doctype html><head>${securityHead}${baseStyle}${errorReporter}</head>${bodyOrFull}${reporter}`;
}

/** Validates an incoming `message` event from an `ArtifactFrame` and returns the clamped pixel height, or `null`. */
export function parseArtifactHeightMessage(
  origin: string,
  data: unknown,
  expectedToken: string,
  minHeight = 140,
  maxHeight = 640,
): number | null {
  if (origin !== "null") return null;
  if (typeof data !== "object" || data === null) return null;
  const rec = data as Record<string, unknown>;
  if (rec.type !== "sokami:artifact-height" || rec.token !== expectedToken) return null;
  if (typeof rec.height !== "number" || !Number.isFinite(rec.height) || rec.height <= 0) return null;
  return Math.max(minHeight, Math.min(maxHeight, Math.ceil(rec.height)));
}

/** Validates an incoming runtime error `message` event from an `ArtifactFrame` (`origin === "null"` + token check). */
export function parseArtifactErrorMessage(
  origin: string,
  data: unknown,
  expectedToken: string,
): ArtifactRuntimeError | null {
  if (origin !== "null") return null;
  if (typeof data !== "object" || data === null) return null;
  const rec = data as Record<string, unknown>;
  if (rec.type !== "sokami:artifact-error" || rec.token !== expectedToken) return null;
  if (typeof rec.message !== "string") return null;
  const message = rec.message.trim().slice(0, 500);
  if (message === "") return null;
  const line = typeof rec.line === "number" && Number.isInteger(rec.line) && rec.line > 0 ? rec.line : undefined;
  const column =
    typeof rec.column === "number" && Number.isInteger(rec.column) && rec.column > 0 ? rec.column : undefined;
  return {
    message,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
  };
}
