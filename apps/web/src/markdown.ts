// Safe offline Markdown + KaTeX renderer with per-call CSPRNG placeholders (single-pass callback restoration),
// length caps, and strict namespace-aware DOM allowlist sanitization (HTML / MathML / SVG isolated).

import type katex from "katex";
import { Marked } from "marked";

const HTML_NS = "http://www.w3.org/1999/xhtml";
const MATH_NS = "http://www.w3.org/1998/Math/MathML";
const SVG_NS = "http://www.w3.org/2000/svg";

const MAX_LATEX_CHARS = 4096;
const MAX_MATH_SPANS = 200;

const ALLOWED_HTML_TAGS = new Set([
  "p",
  "br",
  "hr",
  "strong",
  "b",
  "em",
  "i",
  "del",
  "s",
  "u",
  "code",
  "pre",
  "div",
  "span",
  "button",
  "blockquote",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "a",
  "sup",
  "sub",
  "input",
]);

const ALLOWED_MATH_TAGS = new Set([
  "math",
  "semantics",
  "mrow",
  "mi",
  "mo",
  "mn",
  "ms",
  "mtext",
  "mspace",
  "msup",
  "msub",
  "msubsup",
  "mfrac",
  "msqrt",
  "mroot",
  "mover",
  "munder",
  "munderover",
  "mtable",
  "mtr",
  "mtd",
  "mpadded",
  "mstyle",
  "annotation",
]);

// MathML text integration points: forbid nested <math> / <svg> / HTML elements inside them to stop mXSS.
const MATH_TEXT_INTEGRATION_TAGS = new Set(["mtext", "mi", "mo", "mn", "ms", "annotation"]);

const ALLOWED_SVG_TAGS = new Set(["svg", "path", "line", "rect", "g"]);

// Drop these elements AND their text contents completely (never unwrap raw text back into DOM).
const DROP_WITH_CONTENT_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "noscript",
  "title",
  "textarea",
  "xmp",
  "noembed",
  "noframes",
  "annotation-xml",
  "foreignobject",
  "desc",
  "mglyph",
  "malignmark",
  "template",
]);

const ALLOWED_HTML_ATTRS = new Set([
  "class",
  "href",
  "target",
  "rel",
  "type",
  "checked",
  "disabled",
  "aria-hidden",
  "data-copy-btn",
  "colspan",
  "rowspan",
  "style",
]);

const ALLOWED_MATH_ATTRS = new Set([
  "xmlns",
  "encoding",
  "mathvariant",
  "stretchy",
  "fence",
  "separator",
  "lspace",
  "rspace",
  "accent",
  "display",
  "aria-hidden",
  "class",
  "style",
]);

const ALLOWED_SVG_ATTRS = new Set([
  "xmlns",
  "width",
  "height",
  "viewbox",
  "preserveaspectratio",
  "d",
  "x1",
  "x2",
  "y1",
  "y2",
  "x",
  "y",
  "fill",
  "stroke",
  "stroke-width",
  "aria-hidden",
  "class",
  "style",
]);

// Restrict inline `style` strictly to KaTeX layout metrics inside `.katex` subtrees (never arbitrary markdown).
const SAFE_KATEX_STYLE_PROP =
  /^(?:height|width|min-width|max-width|top|bottom|left|right|margin(?:-(?:left|right|top|bottom))?|padding(?:-(?:left|right|top|bottom))?|vertical-align|font-size|border-(?:bottom|top|left|right)-width|color|background-color|transform)$/;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function generateNonce(source: string): string {
  const bytes = new Uint8Array(8);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    globalThis.crypto.getRandomValues(bytes);
    let hex = "";
    for (const b of bytes) hex += b.toString(16).padStart(2, "0");
    if (!source.includes(hex)) return hex;
  }
  return `${Date.now().toString(36)}x${Math.random().toString(36).slice(2, 10)}`;
}

function isSafeHref(raw: string): { readonly ok: boolean; readonly external: boolean } {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return { ok: false, external: false };
  if (trimmed.startsWith("#")) return { ok: true, external: false };
  try {
    const parsed = new URL(trimmed);
    const ok = parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
    return { ok, external: ok };
  } catch {
    return { ok: false, external: false };
  }
}

function sanitizeStyle(raw: string): string | null {
  if (/url\s*\(|expression\s*\(|import|javascript:/i.test(raw)) return null;
  const kept: string[] = [];
  for (const decl of raw.split(";")) {
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (!SAFE_KATEX_STYLE_PROP.test(prop) || val.length === 0 || val.length > 80) continue;
    if (/^[#a-zA-Z0-9.%,()+\-\s]+$/.test(val)) {
      kept.push(`${prop}:${val}`);
    }
  }
  return kept.length > 0 ? kept.join(";") : null;
}

function isKatexElement(el: Element): boolean {
  const cls = el.getAttribute("class") ?? "";
  return cls.split(/\s+/).some((c) => c === "katex" || c === "katex-display" || c === "sw-math-block");
}

interface MathPlaceholderEntry {
  readonly raw: string;
  readonly html: string;
}

function restoreMathInDom(doc: Document, mathPrefix: string, mathMap: ReadonlyMap<string, MathPlaceholderEntry>): void {
  if (mathMap.size === 0) return;
  const tokenRe = new RegExp(`${mathPrefix}\\d+E`, "g");
  const parser = new DOMParser();

  const restoreRaw = (input: string): string => input.replace(tokenRe, (tok) => mathMap.get(tok)?.raw ?? tok);

  const visit = (node: Node, insideCode: boolean): void => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as Element;
        for (const attr of [...el.attributes]) {
          if (attr.value.includes(mathPrefix)) {
            el.setAttribute(attr.name, restoreRaw(attr.value));
          }
        }
        const tag = el.tagName.toLowerCase();
        visit(el, insideCode || tag === "code" || tag === "pre");
        continue;
      }
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.nodeValue ?? "";
        if (!text.includes(mathPrefix)) continue;
        if (insideCode) {
          child.nodeValue = restoreRaw(text);
          continue;
        }
        tokenRe.lastIndex = 0;
        const frag = doc.createDocumentFragment();
        let lastIndex = 0;
        let match: RegExpExecArray | null = tokenRe.exec(text);
        while (match !== null) {
          if (match.index > lastIndex) {
            frag.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)));
          }
          const entry = mathMap.get(match[0]);
          if (entry === undefined) {
            frag.appendChild(doc.createTextNode(match[0]));
          } else {
            const parsed = parser.parseFromString(entry.html, "text/html");
            for (const inserted of [...parsed.body.childNodes]) {
              frag.appendChild(doc.importNode(inserted, true));
            }
          }
          lastIndex = match.index + match[0].length;
          match = tokenRe.exec(text);
        }
        if (lastIndex < text.length) {
          frag.appendChild(doc.createTextNode(text.slice(lastIndex)));
        }
        child.parentNode?.replaceChild(frag, child);
      }
    }
  };

  visit(doc.body, false);
}

function sanitizeHtml(
  html: string,
  math?: { readonly prefix: string; readonly map: ReadonlyMap<string, MathPlaceholderEntry> },
): string {
  if (typeof DOMParser === "undefined") {
    return escapeHtml(html);
  }
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (math !== undefined && math.map.size > 0) {
    restoreMathInDom(doc, math.prefix, math.map);
  }

  const walk = (node: Node, parentNs: string, insideKatex: boolean, insideMathTextPoint: boolean): void => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.COMMENT_NODE) {
        child.remove();
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as Element;
      const tag = el.tagName.toLowerCase();
      const ns = el.namespaceURI ?? HTML_NS;

      if (DROP_WITH_CONTENT_TAGS.has(tag)) {
        el.remove();
        continue;
      }

      // Enforce strict namespace isolation: no HTML inside MathML/SVG, no nested foreign roots inside MathML text points.
      let allowedAttrs: ReadonlySet<string> | null = null;
      if (ns === HTML_NS) {
        if (parentNs !== HTML_NS || !ALLOWED_HTML_TAGS.has(tag)) {
          el.remove();
          continue;
        }
        allowedAttrs = ALLOWED_HTML_ATTRS;
      } else if (ns === MATH_NS) {
        if (!insideKatex || (insideMathTextPoint && tag === "math") || !ALLOWED_MATH_TAGS.has(tag)) {
          el.remove();
          continue;
        }
        allowedAttrs = ALLOWED_MATH_ATTRS;
      } else if (ns === SVG_NS) {
        if (!insideKatex || insideMathTextPoint || !ALLOWED_SVG_TAGS.has(tag)) {
          el.remove();
          continue;
        }
        allowedAttrs = ALLOWED_SVG_ATTRS;
      } else {
        el.remove();
        continue;
      }

      if (ns === HTML_NS && tag === "input" && el.getAttribute("type")?.toLowerCase() !== "checkbox") {
        el.remove();
        continue;
      }

      const childInsideKatex = insideKatex || (ns === HTML_NS && isKatexElement(el));
      const childInsideMathText = insideMathTextPoint || (ns === MATH_NS && MATH_TEXT_INTEGRATION_TAGS.has(tag));

      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        if (name.startsWith("on") || !allowedAttrs.has(name)) {
          el.removeAttribute(attr.name);
          continue;
        }
        if (name === "href") {
          if (ns !== HTML_NS || tag !== "a") {
            el.removeAttribute(attr.name);
            continue;
          }
          const check = isSafeHref(attr.value);
          if (!check.ok) {
            el.removeAttribute(attr.name);
          } else if (check.external) {
            el.setAttribute("target", "_blank");
            el.setAttribute("rel", "noopener noreferrer nofollow");
          } else {
            el.removeAttribute("target");
            el.removeAttribute("rel");
          }
        } else if (name === "target" || name === "rel") {
          if (ns !== HTML_NS || tag !== "a") {
            el.removeAttribute(attr.name);
          }
        } else if (name === "style") {
          if (!childInsideKatex) {
            el.removeAttribute(attr.name);
            continue;
          }
          const clean = sanitizeStyle(attr.value);
          if (clean === null) el.removeAttribute(attr.name);
          else el.setAttribute("style", clean);
        } else if (name === "xmlns") {
          if ((ns === MATH_NS && attr.value !== MATH_NS) || (ns === SVG_NS && attr.value !== SVG_NS)) {
            el.removeAttribute(attr.name);
          }
        }
      }

      if (ns === HTML_NS && tag === "button") {
        // Always enforce type="button" even when omitted so no rendered button ever submits a form.
        el.setAttribute("type", "button");
      }
      if (ns === HTML_NS && tag === "input") {
        el.setAttribute("disabled", "");
      }
      walk(el, ns, childInsideKatex, childInsideMathText);
    }
  };

  walk(doc.body, HTML_NS, false, false);
  return doc.body.innerHTML;
}

function renderLatex(tex: string, displayMode: boolean, renderer: typeof katex): string {
  if (tex.length > MAX_LATEX_CHARS) {
    return escapeHtml(displayMode ? `$$${tex}$$` : `$${tex}$`);
  }
  try {
    return renderer.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      maxSize: 20,
      maxExpand: 200,
    });
  } catch {
    return escapeHtml(displayMode ? `$$${tex}$$` : `$${tex}$`);
  }
}

/**
 * Extracts fenced code (3+ backticks/tildes) and multi-backtick inline code using a per-call CSPRNG nonce,
 * renders math spans outside code, and returns single-pass replacement tables (immune to nested/self-referential
 * expansion bombs and `$`-pattern interpolation!).
 */
/**
 * Replaces CommonMark inline code spans (exact matching opening/closing backtick run lengths) in strict O(N) time.
 * Defeats cubic O(N^3) / quadratic O(N^2) regex backtracking on unmatched backtick runs while preserving math protection.
 */
export function stashInlineCodeSpans(input: string, stashCode: (match: string) => string): string {
  const runs: Array<{ readonly start: number; readonly len: number }> = [];
  const positionsByLen = new Map<number, number[]>();
  const n = input.length;
  let i = 0;
  while (i < n) {
    if (input.charCodeAt(i) === 96 /* '`' */) {
      const start = i;
      while (i < n && input.charCodeAt(i) === 96) i += 1;
      const len = i - start;
      const runIdx = runs.length;
      runs.push({ start, len });
      let list = positionsByLen.get(len);
      if (list === undefined) {
        list = [];
        positionsByLen.set(len, list);
      }
      list.push(runIdx);
    } else {
      i += 1;
    }
  }
  if (runs.length < 2) return input;

  const cursorByLen = new Map<number, number>();
  const out: string[] = [];
  let pos = 0;
  let runIdx = 0;

  while (runIdx < runs.length) {
    const run = runs[runIdx];
    if (run === undefined) break;
    if (run.start > pos) {
      out.push(input.slice(pos, run.start));
    }
    const list = positionsByLen.get(run.len);
    let cursor = cursorByLen.get(run.len) ?? 0;
    if (list !== undefined) {
      while (cursor < list.length && (list[cursor] ?? -1) <= runIdx) {
        cursor += 1;
      }
      cursorByLen.set(run.len, cursor);
    }
    const closeRunIdx = list !== undefined && cursor < list.length ? list[cursor] : undefined;
    const closeRun = closeRunIdx !== undefined ? runs[closeRunIdx] : undefined;
    if (closeRunIdx !== undefined && closeRun !== undefined) {
      const spanEnd = closeRun.start + closeRun.len;
      out.push(stashCode(input.slice(run.start, spanEnd)));
      pos = spanEnd;
      runIdx = closeRunIdx + 1;
    } else {
      const runEnd = run.start + run.len;
      out.push(input.slice(run.start, runEnd));
      pos = runEnd;
      runIdx += 1;
    }
  }
  if (pos < n) {
    out.push(input.slice(pos));
  }
  return out.join("");
}

function protectMath(
  source: string,
  renderer?: typeof katex,
): {
  readonly text: string;
  readonly mathPrefix: string;
  readonly mathMap: Map<string, MathPlaceholderEntry>;
} {
  // Normalize CRLF / standalone CR so fenced code blocks always match closing fences reliably.
  const normalized = source.replace(/\r\n?/g, "\n");
  const nonce = generateNonce(normalized);
  const codePrefix = `SWC${nonce}I`;
  const mathPrefix = `SWM${nonce}I`;
  const codeMap = new Map<string, string>();
  const mathMap = new Map<string, MathPlaceholderEntry>();

  let codeSeq = 0;
  const stashCode = (match: string): string => {
    const token = `${codePrefix}${codeSeq++}E`;
    codeMap.set(token, match);
    return token;
  };

  // Match 3+ backtick or tilde fences using a backreference so 4-backtick fences stay intact.
  let work = normalized.replace(
    /^([ \t]{0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}\2[ \t]*(?=\n|$)|$)/gm,
    stashCode,
  );
  // Match multi-backtick inline code spans (`` `foo` ``) in linear O(N) time.
  work = stashInlineCodeSpans(work, stashCode);

  let mathSeq = 0;
  const stashMath = (rawMatch: string, tex: string, displayMode: boolean): string => {
    if (mathSeq >= MAX_MATH_SPANS) return rawMatch;
    const token = `${mathPrefix}${mathSeq++}E`;
    const rendered = renderer ? renderLatex(tex.trim(), displayMode, renderer) : escapeHtml(rawMatch);
    mathMap.set(token, {
      raw: rawMatch,
      html: displayMode ? `<div class="sw-math-block">${rendered}</div>` : rendered,
    });
    return token;
  };

  work = work.replace(/\$\$([\s\S]+?)\$\$/g, (m, body: string) => stashMath(m, body, true));
  work = work.replace(/(^|[^\\$])\$([^\s$][^$\n]*?[^\s$]|[^\s$\\])\$/g, (m, prefix: string, body: string) => {
    if (/^\d+(?:[.,]\d+)?$/.test(body)) return m;
    return `${prefix}${stashMath(m.slice(prefix.length), body, false)}`;
  });

  // Single-pass callback restore for code tokens (never treats `$` sequences as regex replacements!).
  if (codeMap.size > 0) {
    const codeRe = new RegExp(`${codePrefix}\\d+E`, "g");
    work = work.replace(codeRe, (tok) => codeMap.get(tok) ?? tok);
  }
  return { text: work, mathPrefix, mathMap };
}

const markedCache = new Map<string, Marked>();

function getMarked(copyLabel: string): Marked {
  const existing = markedCache.get(copyLabel);
  if (existing !== undefined) return existing;
  const instance = new Marked({ gfm: true, breaks: true });
  instance.use({
    renderer: {
      html(token) {
        return escapeHtml(token.text);
      },
      image(token) {
        const label = (token.text ?? "").trim() || "image";
        return escapeHtml(`[${label}]`);
      },
      code(token) {
        const lang = (token.lang ?? "").trim().replace(/[^a-zA-Z0-9_+-]/g, "") || "text";
        // Never duplicate code into `data-*` or call `encodeURIComponent` (crashes on lone UTF-16 surrogates!).
        // `MarkdownView` reads `textContent` directly from `code.sw-code-block`.
        return `<div class="sw-code-wrap not-typeset"><div class="sw-code-head"><span>${escapeHtml(lang)}</span><button type="button" class="sw-code-copy" data-copy-btn="1">${escapeHtml(copyLabel)}</button></div><pre class="sw-code-scroll"><code class="sw-code-block">${escapeHtml(token.text)}</code></pre></div>`;
      },
    },
  });
  if (markedCache.size > 8) markedCache.clear();
  markedCache.set(copyLabel, instance);
  return instance;
}

/** Renders Markdown + KaTeX math into strictly sanitized HTML safe for `dangerouslySetInnerHTML`. */
export function renderSafeMarkdown(markdown: string, copyLabel: string, renderer?: typeof katex) {
  const { text, mathPrefix, mathMap } = protectMath(markdown, renderer);
  const instance = getMarked(copyLabel);
  const html = instance.parse(text, { async: false });
  // Restore math strictly inside parsed DOM text nodes (preserving literal `$...$` inside <code>/<pre>/href attrs)
  // before running the strict allowlist sanitizer pass.
  return {
    html: sanitizeHtml(html, mathMap.size > 0 ? { prefix: mathPrefix, map: mathMap } : undefined),
    hasMath: mathMap.size > 0,
  };
}
