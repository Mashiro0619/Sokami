import type { Spec } from "@json-render/core";
import {
  Component,
  createContext,
  type ErrorInfo,
  Fragment,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { enUS, type WebMessageKey } from "../i18n.ts";
import { downloadBlob, renderSvgToImageBlob } from "../lib/offscreen-capture.ts";
import {
  buildWebArtifactSrcDoc,
  hashWebArtifactContent,
  isValidWebSpecShape,
  measureWebSpecElementUnits,
  type RichFenceKind,
  shouldAutoPreviewWebArtifact,
  splitRichMarkdownSegments,
  stripUnsafeWebSvgMarkup,
  WEB_SPEC_MAX_DEPTH,
  WEB_SPEC_MAX_ELEMENTS,
  WEB_SPEC_MAX_LIST_ITEMS,
  WEB_SPEC_MAX_PATCH_LINES,
  WEB_SPEC_MAX_RAW_CHARS,
  WEB_SPEC_MAX_TABLE_COLS,
  WEB_SPEC_MAX_TABLE_ROWS,
  WEB_SPEC_MAX_TABS,
  WEB_SPEC_MAX_TOTAL_CELLS,
} from "../lib/rich-fences.ts";
import { renderSafeMarkdown } from "../markdown.ts";

/** Optional same-origin opaque sandbox URL (`/sandbox/artifact.html`) provided by `@sokami/host-remote`. */
export const ArtifactSandboxContext = createContext<string | null>(null);

type WebTranslate = (key: WebMessageKey, params?: Record<string, string | number>) => string;

interface MarkdownViewProps {
  readonly content: string;
  readonly copyLabel: string;
  readonly copiedLabel: string;
  readonly t?: WebTranslate;
}

function readWebDark(): boolean {
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  return root.dataset.theme === "dark" || root.classList.contains("dark");
}

function useWebDarkMode(): boolean {
  const [dark, setDark] = useState<boolean>(readWebDark);
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    const sync = () => setDark(readWebDark());
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["class", "data-theme"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy (needed on plain HTTP LAN origins).
    }
  }
  if (typeof document === "undefined") return false;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";
const ALLOWED_SVG_TAGS = new Set([
  "svg",
  "g",
  "defs",
  "title",
  "desc",
  "style",
  "symbol",
  "use",
  "clippath",
  "mask",
  "pattern",
  "marker",
  "lineargradient",
  "radialgradient",
  "stop",
  "filter",
  "fegaussianblur",
  "feoffset",
  "feblend",
  "fecolormatrix",
  "fecomponenttransfer",
  "fefuncr",
  "fefuncg",
  "fefuncb",
  "fefunca",
  "fecomposite",
  "feflood",
  "femerge",
  "femergenode",
  "fedropshadow",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "textpath",
  "a",
  "switch",
  "view",
]);
const ALLOWED_SVG_ATTRS = new Set([
  "id",
  "class",
  "style",
  "role",
  "tabindex",
  "viewbox",
  "preserveaspectratio",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "fx",
  "fy",
  "fr",
  "d",
  "points",
  "dx",
  "dy",
  "rotate",
  "transform",
  "transform-origin",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "opacity",
  "visibility",
  "display",
  "overflow",
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant",
  "letter-spacing",
  "word-spacing",
  "text-anchor",
  "text-decoration",
  "text-rendering",
  "dominant-baseline",
  "alignment-baseline",
  "baseline-shift",
  "direction",
  "writing-mode",
  "unicode-bidi",
  "space",
  "lang",
  "clip-path",
  "clip-rule",
  "mask",
  "filter",
  "marker-start",
  "marker-mid",
  "marker-end",
  "markerwidth",
  "markerheight",
  "markerunits",
  "refx",
  "refy",
  "orient",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientunits",
  "gradienttransform",
  "spreadmethod",
  "patternunits",
  "patterncontentunits",
  "patterntransform",
  "maskunits",
  "maskcontentunits",
  "clippathunits",
  "filterunits",
  "primitiveunits",
  "stddeviation",
  "in",
  "in2",
  "result",
  "mode",
  "type",
  "values",
  "operator",
  "k1",
  "k2",
  "k3",
  "k4",
  "flood-color",
  "flood-opacity",
  "edgemode",
  "href",
  "startoffset",
  "method",
  "spacing",
  "textlength",
  "lengthadjust",
  "pathlength",
  "shape-rendering",
  "vector-effect",
  "paint-order",
  "pointer-events",
  "cursor",
  "xmlns",
  "xlink",
  "version",
  "baseprofile",
]);
const URL_REF_ATTRS = new Set([
  "fill",
  "stroke",
  "clip-path",
  "mask",
  "filter",
  "marker-start",
  "marker-mid",
  "marker-end",
]);

function isSafeFragmentHref(raw: string): boolean {
  const compact = Array.from(raw, (ch) => (ch.charCodeAt(0) <= 0x20 ? "" : ch))
    .join("")
    .toLowerCase();
  return compact === "" || compact.startsWith("#");
}

function isSafeCssText(raw: string): boolean {
  if (raw.includes("\\")) return false;
  const lower = raw.toLowerCase();
  if (
    lower.includes("expression(") ||
    lower.includes("@import") ||
    lower.includes("@font-face") ||
    lower.includes("javascript:") ||
    lower.includes("vbscript:") ||
    lower.includes("behavior:") ||
    lower.includes("-moz-binding") ||
    lower.includes("image-set(")
  ) {
    return false;
  }
  for (const m of lower.matchAll(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/g)) {
    const target = (m[2] ?? "").trim();
    if (!target.startsWith("#")) return false;
  }
  if (/url\s*\(\s*['"]?\s*(?!#)/u.test(lower)) return false;
  return true;
}

/** Fail-closed XML DOM sanitizer for inline Mermaid SVG injection. */
function sanitizeWebRenderedSvg(rawSvg: string): string {
  const stripped = stripUnsafeWebSvgMarkup(rawSvg);
  if (typeof DOMParser === "undefined" || typeof XMLSerializer === "undefined") return "";
  try {
    const doc = new DOMParser().parseFromString(stripped, "image/svg+xml");
    if (doc.getElementsByTagName("parsererror").length > 0 || doc.querySelector("parsererror") !== null) return "";
    const root = doc.documentElement;
    if (root === null || root.localName.toLowerCase() !== "svg" || root.namespaceURI !== SVG_NS) return "";

    const stripNodes = (parent: Node): void => {
      for (const child of [...parent.childNodes]) {
        if (child.nodeType === 4 || child.nodeType === 7 || child.nodeType === 8) {
          child.parentNode?.removeChild(child);
        } else if (child.nodeType === 1) {
          stripNodes(child);
        }
      }
    };
    stripNodes(root);

    for (const el of [root, ...root.getElementsByTagName("*")]) {
      if (el !== root && el.parentNode === null) continue;
      const local = el.localName.toLowerCase();
      if (el.namespaceURI !== SVG_NS || !ALLOWED_SVG_TAGS.has(local)) {
        el.remove();
        continue;
      }
      if (local === "style") {
        const cssText = (el.textContent ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
        if (!isSafeCssText(cssText)) {
          el.remove();
          continue;
        }
        if (cssText !== el.textContent) el.textContent = cssText;
      }
      if (local === "use") {
        let external = false;
        for (const attr of [...el.attributes]) {
          if (attr.localName.toLowerCase() === "href" && !isSafeFragmentHref(attr.value)) {
            external = true;
            break;
          }
        }
        if (external) {
          el.remove();
          continue;
        }
      }
      for (const attr of [...el.attributes]) {
        const attrLocal = attr.localName.toLowerCase();
        const attrFull = attr.name.toLowerCase();
        if (attrFull.startsWith("xmlns")) {
          if (attrFull !== "xmlns" && attrFull !== "xmlns:xlink") {
            el.removeAttribute(attr.name);
          }
          continue;
        }
        if (attrLocal.startsWith("on") || !ALLOWED_SVG_ATTRS.has(attrLocal)) {
          el.removeAttribute(attr.name);
          continue;
        }
        if (attrLocal === "href") {
          // Match desktop `rich-blocks.tsx`: keep only in-document `#` fragment refs so Mermaid nodes never navigate the SPA away.
          if (!isSafeFragmentHref(attr.value)) el.removeAttribute(attr.name);
          continue;
        }
        if (attrLocal === "style" && !isSafeCssText(attr.value)) {
          el.removeAttribute(attr.name);
          continue;
        }
        if (URL_REF_ATTRS.has(attrLocal) && !isSafeCssText(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    }
    return new XMLSerializer().serializeToString(root);
  } catch {
    return "";
  }
}

let webMermaidQueue: Promise<unknown> = Promise.resolve();
let webMermaidSeq = 1;

async function renderWebMermaidSerialized(source: string, dark: boolean, isCancelled: () => boolean): Promise<string> {
  const run = async (): Promise<string> => {
    if (isCancelled()) return "";
    const mod = await import("mermaid");
    if (isCancelled()) return "";
    const mermaid = mod.default;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      secure: [
        "secure",
        "securityLevel",
        "startOnLoad",
        "maxTextSize",
        "maxEdges",
        "htmlLabels",
        "themeCSS",
        "fontFamily",
      ],
      suppressErrorRendering: true,
      theme: dark ? "dark" : "neutral",
      htmlLabels: false,
      flowchart: { useMaxWidth: true },
      sequence: { useMaxWidth: true },
    });
    const id = `sw-mmd-${webMermaidSeq++}`;
    const { svg } = await mermaid.render(id, source);
    const cleaned = sanitizeWebRenderedSvg(svg);
    if (cleaned === "") {
      throw new Error("Sanitized SVG output was rejected as unsafe or malformed.");
    }
    return cleaned;
  };
  const next = webMermaidQueue.then(run, run);
  webMermaidQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function WebMermaidCard({
  code,
  incomplete,
  copyLabel,
  copiedLabel,
  t,
}: {
  code: string;
  incomplete: boolean;
  copyLabel: string;
  copiedLabel: string;
  t?: WebTranslate;
}) {
  const dark = useWebDarkMode();
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (incomplete || mode !== "preview" || code.trim() === "") return;
    let cancelled = false;
    void renderWebMermaidSerialized(code, dark, () => cancelled).then(
      (cleaned) => {
        if (!cancelled && cleaned !== "") {
          setSvg(cleaned);
          setError(null);
        }
      },
      (err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [code, dark, incomplete, mode]);

  const handleExportPng = (): void => {
    if (svg === null) return;
    setExportError(null);
    void renderSvgToImageBlob(svg, { format: "image/png", backgroundColor: dark ? "#0a0a0a" : "#ffffff" })
      .then((blob) => downloadBlob(blob, `mermaid-${Date.now()}.png`))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        setExportError(t ? t("rich.exportFailed", { message: msg }) : msg);
      });
  };

  return (
    <div className="not-typeset my-3 overflow-hidden rounded-xl border border-border bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-surface-2/60 px-3 py-1.5 text-xs">
        <span className="min-w-0 truncate font-medium text-fg">{t ? t("rich.mermaid") : "Mermaid"}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          {svg !== null ? (
            <button type="button" className="sw-code-copy whitespace-nowrap" onClick={handleExportPng}>
              {t ? t("rich.exportPng") : "PNG"}
            </button>
          ) : null}
          <button
            type="button"
            className="sw-code-copy whitespace-nowrap"
            onClick={() => setMode((m) => (m === "preview" ? "source" : "preview"))}
          >
            {mode === "preview" ? (t ? t("rich.source") : "Source") : t ? t("rich.preview") : "Preview"}
          </button>
          <button
            type="button"
            className="sw-code-copy whitespace-nowrap"
            onClick={() =>
              void copyTextWithFallback(code).then((ok) => {
                if (ok) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1200);
                }
              })
            }
          >
            {copied ? copiedLabel : copyLabel}
          </button>
        </div>
      </div>
      {exportError !== null ? <div className="px-3 pt-2 text-xs text-danger">{exportError}</div> : null}
      {mode === "source" ? (
        <pre className="sw-code-scroll p-3 text-xs">
          <code>{code}</code>
        </pre>
      ) : error !== null ? (
        <div className="p-3 text-xs text-danger">{t ? t("rich.renderError", { message: error }) : error}</div>
      ) : svg !== null ? (
        // biome-ignore lint/security/noDangerouslySetInnerHtml: Mermaid runs locked with `securityLevel: 'strict'` + fail-closed XML DOM allowlist sanitizer.
        <div className="overflow-x-auto p-3" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <div className="p-3 text-xs text-muted">
          {incomplete ? (t ? t("rich.rendering") : "Rendering…") : t ? t("rich.loadingDiagram") : "Loading diagram…"}
        </div>
      )}
    </div>
  );
}

function deliverToIframeWindow(deliveredWindows: WeakSet<Window>, win: Window | null | undefined, html: string): void {
  if (win === null || win === undefined) return;
  if (deliveredWindows.has(win)) return;
  deliveredWindows.add(win);
  win.postMessage({ type: "sokami:render-artifact", html }, "*");
}

function WebArtifactCard({
  kind,
  metastring,
  code,
  incomplete,
  copyLabel,
  copiedLabel,
  t,
}: {
  kind: "html" | "svg";
  metastring: string;
  code: string;
  incomplete: boolean;
  copyLabel: string;
  copiedLabel: string;
  t?: WebTranslate;
}) {
  const dark = useWebDarkMode();
  const sandboxUrl = useContext(ArtifactSandboxContext);
  const useRemoteSandbox = kind === "html" && sandboxUrl !== null;
  const autoPreview = useMemo(() => shouldAutoPreviewWebArtifact(kind, code, metastring), [kind, code, metastring]);
  const [userMode, setUserMode] = useState<"preview" | "source" | null>(null);
  const mode = userMode ?? (autoPreview ? "preview" : "source");
  const [copied, setCopied] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const deliveredWindowsRef = useRef<WeakSet<Window>>(new WeakSet());

  const srcDoc = useMemo(
    () => buildWebArtifactSrcDoc(kind, code, dark, { allowScripts: useRemoteSandbox }),
    [kind, code, dark, useRemoteSandbox],
  );
  const srcDocKey = useMemo(() => hashWebArtifactContent(srcDoc), [srcDoc]);

  // When hosted same-origin by `@sokami/host-remote`, deliver HTML into `/sandbox/artifact.html`
  // which sets its own HTTP `Content-Security-Policy: sandbox allow-scripts allow-forms; ...`
  // (preventing CSP3 inheritance from blocking artifact scripts while keeping parent `script-src 'self'`).
  useEffect(() => {
    if (!useRemoteSandbox || mode !== "preview" || incomplete) return;
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== "null" || event.source !== iframeRef.current?.contentWindow) return;
      if (
        event.data &&
        typeof event.data === "object" &&
        (event.data as { type?: unknown }).type === "sokami:artifact-ready"
      ) {
        deliverToIframeWindow(deliveredWindowsRef.current, iframeRef.current?.contentWindow, srcDoc);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [useRemoteSandbox, mode, incomplete, srcDoc]);

  const handleExportPng = (): void => {
    if (kind !== "svg") return;
    setExportError(null);
    void renderSvgToImageBlob(stripUnsafeWebSvgMarkup(code), { format: "image/png" })
      .then((blob) => downloadBlob(blob, `artifact-${Date.now()}.png`))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        setExportError(t ? t("rich.exportFailed", { message: msg }) : msg);
      });
  };

  const title =
    kind === "html"
      ? t
        ? t("rich.htmlArtifact")
        : "HTML Artifact (Sandbox)"
      : t
        ? t("rich.svgArtifact")
        : "SVG Artifact (Sandbox)";

  return (
    <div className="not-typeset my-3 overflow-hidden rounded-xl border border-border bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-surface-2/60 px-3 py-1.5 text-xs">
        <span className="min-w-0 truncate font-medium text-fg">{title}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          {kind === "svg" && !incomplete ? (
            <button type="button" className="sw-code-copy whitespace-nowrap" onClick={handleExportPng}>
              {t ? t("rich.exportPng") : "PNG"}
            </button>
          ) : null}
          <button
            type="button"
            className="sw-code-copy whitespace-nowrap"
            onClick={() => setUserMode(mode === "preview" ? "source" : "preview")}
          >
            {mode === "preview" ? (t ? t("rich.source") : "Source") : t ? t("rich.preview") : "Preview"}
          </button>
          <button
            type="button"
            className="sw-code-copy whitespace-nowrap"
            onClick={() =>
              void copyTextWithFallback(code).then((ok) => {
                if (ok) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1200);
                }
              })
            }
          >
            {copied ? copiedLabel : copyLabel}
          </button>
        </div>
      </div>
      {exportError !== null ? <div className="px-3 pt-2 text-xs text-danger">{exportError}</div> : null}
      {mode === "source" || incomplete ? (
        <pre className="sw-code-scroll p-3 text-xs">
          <code>{code}</code>
        </pre>
      ) : useRemoteSandbox ? (
        <iframe
          key={`${sandboxUrl}:${dark ? "d" : "l"}:${srcDocKey}`}
          ref={iframeRef}
          title={title}
          sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer"
          src={sandboxUrl}
          onLoad={() => deliverToIframeWindow(deliveredWindowsRef.current, iframeRef.current?.contentWindow, srcDoc)}
          className={`h-80 w-full border-0 ${dark ? "bg-[#0a0a0a]" : "bg-white"}`}
        />
      ) : (
        <iframe
          title={title}
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          className={`h-80 w-full border-0 ${dark ? "bg-[#0a0a0a]" : "bg-white"}`}
        />
      )}
    </div>
  );
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hasForbiddenKey(rec: Record<string, unknown>): boolean {
  for (const k of Object.keys(rec)) {
    if (FORBIDDEN_KEYS.has(k)) return true;
  }
  return false;
}

const ALLOWED_WEB_PATCH_OPS = new Set(["add", "replace", "remove"]);

function hasForbiddenPatchPath(path: string): boolean {
  for (const seg of path.split("/")) {
    if (FORBIDDEN_KEYS.has(seg)) return true;
  }
  return false;
}

function validateNestedWebNode(node: unknown, depth: number, counter: { count: number; cells: number }): boolean {
  if (depth > WEB_SPEC_MAX_DEPTH || !isPlainRecord(node) || hasForbiddenKey(node)) return false;
  if (typeof node.type !== "string" || node.type.trim() === "" || FORBIDDEN_KEYS.has(node.type)) return false;
  if (node.slots !== undefined || node.repeat !== undefined) return false;
  counter.count += 1;
  if (counter.count > WEB_SPEC_MAX_ELEMENTS) return false;
  if (node.props !== undefined && (!isPlainRecord(node.props) || hasForbiddenKey(node.props))) return false;
  const units = measureWebSpecElementUnits(node);
  if (units === null) return false;
  counter.cells += units;
  if (counter.cells > WEB_SPEC_MAX_TOTAL_CELLS) return false;
  if (node.children !== undefined) {
    if (!Array.isArray(node.children) || node.children.length > WEB_SPEC_MAX_ELEMENTS) return false;
    for (const c of node.children) {
      if (!validateNestedWebNode(c, depth + 1, counter)) return false;
    }
  }
  return true;
}

function isValidWebSpec(candidate: unknown): candidate is Spec {
  return isValidWebSpecShape(candidate);
}

async function loadSpecParser() {
  const { compileSpecStream, nestedToFlat } = await import("@json-render/core");
  return { compileSpecStream, nestedToFlat };
}

type SpecParser = Awaited<ReturnType<typeof loadSpecParser>>;

function parseWebSpec(raw: string, incomplete: boolean, { compileSpecStream, nestedToFlat }: SpecParser): Spec | null {
  if (raw.length > WEB_SPEC_MAX_RAW_CHARS) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const lines = trimmed.split(/\r?\n/);
  const first = lines.find((l) => l.trim() !== "")?.trim() ?? "";
  if (first.startsWith("{") && first.includes('"op"') && first.includes('"path"')) {
    if (lines.length > WEB_SPEC_MAX_PATCH_LINES) return null;
    const validLines: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i]?.trim() ?? "";
      if (l === "" || (incomplete && i === lines.length - 1 && !l.endsWith("}"))) continue;
      try {
        const obj = JSON.parse(l) as Record<string, unknown>;
        if (typeof obj.op === "string" && typeof obj.path === "string") {
          if (!ALLOWED_WEB_PATCH_OPS.has(obj.op) || hasForbiddenPatchPath(obj.path)) return null;
          validLines.push(l);
        }
      } catch {
        // skip partial line
      }
    }
    if (validLines.length === 0) return null;
    try {
      const compiled = compileSpecStream(validLines.join("\n"));
      return isValidWebSpec(compiled) ? compiled : null;
    } catch {
      return null;
    }
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isValidWebSpec(parsed)) return parsed;
    if (validateNestedWebNode(parsed, 0, { count: 0, cells: 0 })) {
      const flat = nestedToFlat(parsed as Record<string, unknown>);
      return isValidWebSpec(flat) ? flat : null;
    }
  } catch {
    // streaming incomplete json
  }
  return null;
}

function WebSpecTabs({
  tabs,
}: {
  tabs: ReadonlyArray<{ readonly value: string; readonly label: string; readonly content: string }>;
}) {
  const [activeIdx, setActiveIdx] = useState<number>(0);
  if (tabs.length === 0) return null;
  const safeIdx = activeIdx >= 0 && activeIdx < tabs.length ? activeIdx : 0;
  const current = tabs[safeIdx];
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1 border-b border-border/70 pb-1">
        {tabs.map((tab, idx) => (
          <button
            // biome-ignore lint/suspicious/noArrayIndexKey: index disambiguates duplicate or empty tab values in static specs.
            key={`${idx}:${tab.value}`}
            type="button"
            onClick={() => setActiveIdx(idx)}
            className={`rounded-md px-2 py-1 text-xs transition-colors ${
              idx === safeIdx ? "bg-surface-2 font-medium text-fg" : "text-muted hover:text-fg"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {current !== undefined ? <div className="text-xs leading-relaxed text-muted">{current.content}</div> : null}
    </div>
  );
}

function renderWebSpecElement(
  spec: Spec,
  id: string,
  depth = 0,
  seen = new Set<string>(),
  budget = { count: 0, cells: 0 },
): ReactNode {
  if (depth > WEB_SPEC_MAX_DEPTH || !Object.hasOwn(spec.elements, id) || seen.has(id)) return null;
  budget.count += 1;
  if (budget.count > WEB_SPEC_MAX_ELEMENTS) return null;
  const el = spec.elements[id];
  if (el === undefined) return null;
  const nextSeen = new Set(seen);
  nextSeen.add(id);
  const props = (el.props ?? {}) as Record<string, unknown>;
  const children: ReactNode[] = [];
  const childIds = el.children ?? [];
  for (let idx = 0; idx < childIds.length; idx += 1) {
    if (budget.count >= WEB_SPEC_MAX_ELEMENTS || budget.cells >= WEB_SPEC_MAX_TOTAL_CELLS) break;
    const cid = childIds[idx];
    if (cid === undefined || !Object.hasOwn(spec.elements, cid)) continue;
    const childNode = renderWebSpecElement(spec, cid, depth + 1, nextSeen, budget);
    if (childNode !== null) {
      children.push(<Fragment key={`${idx}:${cid}`}>{childNode}</Fragment>);
    }
  }
  const str = (v: unknown, fb = ""): string =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : fb;
  const strArr = (v: unknown, maxLen: number): string[] =>
    Array.isArray(v) ? v.slice(0, maxLen).map((item) => str(item)) : [];

  switch (el.type) {
    case "Card":
      return (
        <div className="space-y-2 rounded-lg border border-border bg-bg p-3">
          {props.title ? <div className="text-sm font-semibold text-fg">{str(props.title)}</div> : null}
          {props.description ? <div className="text-xs text-muted">{str(props.description)}</div> : null}
          <div className="space-y-2">{children}</div>
        </div>
      );
    case "Stack":
      return (
        <div
          className={`flex min-w-0 gap-2 ${props.direction === "horizontal" || props.direction === "row" ? "flex-row flex-wrap" : "flex-col"}`}
        >
          {children}
        </div>
      );
    case "Grid":
      return <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">{children}</div>;
    case "Heading":
      return <h4 className="text-sm font-semibold text-fg">{str(props.text ?? props.title)}</h4>;
    case "Text":
      return <p className="text-xs leading-relaxed text-muted">{str(props.text ?? props.content)}</p>;
    case "Metric":
      return (
        <div className="rounded-md border border-border/70 bg-surface-2/60 px-2.5 py-2">
          <div className="text-[11px] text-muted">{str(props.label)}</div>
          <div className="text-base font-semibold text-fg tabular-nums">{str(props.value)}</div>
        </div>
      );
    case "Badge":
      return (
        <span className="inline-block rounded-full border border-border px-2 py-0.5 text-[11px] font-medium text-fg">
          {str(props.text ?? props.label)}
        </span>
      );
    case "Alert":
      return (
        <div className="rounded-md border border-border bg-surface-2/60 px-3 py-2 text-xs text-fg">
          {props.title ? <div className="font-semibold">{str(props.title)}</div> : null}
          <div>{str(props.message ?? props.description)}</div>
          {children}
        </div>
      );
    case "Progress": {
      const max = typeof props.max === "number" && Number.isFinite(props.max) && props.max > 0 ? props.max : 100;
      const val =
        typeof props.value === "number" && Number.isFinite(props.value) ? Math.max(0, Math.min(max, props.value)) : 0;
      const pct = Math.round((val / max) * 100);
      return (
        <div className="space-y-1 text-xs">
          <div className="flex justify-between text-fg">
            <span>{str(props.label)}</span>
            <span className="font-mono">{pct}%</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-surface-2">
            <div className="h-full bg-accent" style={{ width: `${pct}%` }} />
          </div>
        </div>
      );
    }
    case "Table": {
      const remainingBeforeHeader = Math.max(0, WEB_SPEC_MAX_TOTAL_CELLS - budget.cells);
      const columns = strArr(props.columns, Math.min(WEB_SPEC_MAX_TABLE_COLS, remainingBeforeHeader));
      budget.cells += columns.length;
      const rawRows = (Array.isArray(props.rows) ? props.rows : []).slice(0, WEB_SPEC_MAX_TABLE_ROWS);
      const boundedRows: unknown[][] = [];
      for (const row of rawRows) {
        const remaining = WEB_SPEC_MAX_TOTAL_CELLS - budget.cells;
        if (remaining <= 0) break;
        const maxCols = Math.min(WEB_SPEC_MAX_TABLE_COLS, remaining);
        const cells = Array.isArray(row)
          ? row.slice(0, maxCols)
          : isPlainRecord(row)
            ? Object.keys(row)
                .slice(0, maxCols)
                .map((k) => row[k])
            : [row];
        budget.cells += Math.max(1, cells.length);
        boundedRows.push(cells);
      }
      return (
        <div className="overflow-x-auto rounded-lg border border-border/70">
          <table className="w-full border-collapse text-left text-xs">
            {columns.length > 0 ? (
              <thead className="bg-surface-2/60">
                <tr>
                  {columns.map((col, idx) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: static column header order.
                    <th key={idx} className="border-b border-border/70 px-2.5 py-1.5 font-medium text-fg">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
            ) : null}
            <tbody>
              {boundedRows.map((cells, rIdx) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static row order.
                <tr key={rIdx} className="border-b border-border/50 last:border-b-0">
                  {cells.map((cell, cIdx) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: static cell order.
                    <td key={cIdx} className="px-2.5 py-1.5 text-fg">
                      {str(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case "Tabs": {
      const remainingTabs = Math.max(0, Math.floor((WEB_SPEC_MAX_TOTAL_CELLS - budget.cells) / 2));
      const rawTabs = (Array.isArray(props.tabs) ? props.tabs : []).slice(
        0,
        Math.min(WEB_SPEC_MAX_TABS, remainingTabs),
      );
      const tabs = rawTabs
        .filter((item): item is Record<string, unknown> => isPlainRecord(item))
        .map((item, idx) => ({
          value: str(item.value ?? item.id, `tab-${idx}`),
          label: str(item.label ?? item.title, `Tab ${idx + 1}`),
          content: str(item.content ?? item.text),
        }));
      budget.cells += tabs.length * 2;
      return <WebSpecTabs tabs={tabs} />;
    }
    case "List": {
      const remainingItems = Math.max(0, WEB_SPEC_MAX_TOTAL_CELLS - budget.cells);
      const items = strArr(props.items, Math.min(WEB_SPEC_MAX_LIST_ITEMS, remainingItems));
      budget.cells += items.length;
      return (
        <ul className="list-disc space-y-1 pl-4 text-xs text-fg">
          {items.map((item, idx) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static list order.
            <li key={idx}>{item}</li>
          ))}
        </ul>
      );
    }
    case "Code":
      return (
        <pre className="overflow-x-auto rounded-md bg-surface-2 px-3 py-2 font-mono text-xs leading-relaxed text-fg">
          <code>{str(props.code ?? props.text)}</code>
        </pre>
      );
    case "Button":
      return (
        <button
          type="button"
          className="inline-flex items-center rounded-md border border-border bg-surface-2/70 px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface-2"
        >
          {str(props.label ?? props.text, "Action")}
        </button>
      );
    case "Separator":
      return <hr className="border-border" />;
    default:
      return (
        <div className="space-y-1">
          <div className="font-mono text-[11px] text-muted">{el.type}</div>
          {children}
        </div>
      );
  }
}

class WebGenUiErrorBoundary extends Component<
  { readonly resetKey: string; readonly fallback: (msg: string) => ReactNode; readonly children: ReactNode },
  { readonly errorMessage: string | null }
> {
  override state = { errorMessage: null as string | null };

  static getDerivedStateFromError(error: unknown) {
    return { errorMessage: error instanceof Error ? error.message : String(error) };
  }

  override componentDidUpdate(prevProps: { readonly resetKey: string }): void {
    if (this.state.errorMessage !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ errorMessage: null });
    }
  }

  override componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // Handled inline without taking down the message list.
  }

  override render(): ReactNode {
    if (this.state.errorMessage !== null) return this.props.fallback(this.state.errorMessage);
    return this.props.children;
  }
}

function WebGenUiCard({
  code,
  incomplete,
  copyLabel,
  copiedLabel,
  t,
}: {
  code: string;
  incomplete: boolean;
  copyLabel: string;
  copiedLabel: string;
  t?: WebTranslate;
}) {
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [copied, setCopied] = useState(false);
  const [parser, setParser] = useState<SpecParser>();
  const [failed, setFailed] = useState(false);
  const preview = mode === "preview" && code.length <= WEB_SPEC_MAX_RAW_CHARS;
  useEffect(() => {
    if (!preview || parser || failed) return;
    let active = true;
    void loadSpecParser().then(
      (value) => {
        if (active) setParser(value);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [preview, parser, failed]);
  const spec = useMemo(
    () => (preview && parser ? parseWebSpec(code, incomplete, parser) : null),
    [code, incomplete, parser, preview],
  );

  return (
    <div className="not-typeset my-3 overflow-hidden rounded-xl border border-border bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-surface-2/60 px-3 py-1.5 text-xs">
        <span className="min-w-0 truncate font-medium text-fg">{t ? t("rich.genUi") : "Interactive UI"}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            className="sw-code-copy whitespace-nowrap"
            onClick={() => setMode((m) => (m === "preview" ? "source" : "preview"))}
          >
            {mode === "preview" ? (t ? t("rich.source") : "Source") : t ? t("rich.preview") : "Preview"}
          </button>
          <button
            type="button"
            className="sw-code-copy whitespace-nowrap"
            onClick={() =>
              void copyTextWithFallback(code).then((ok) => {
                if (ok) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1200);
                }
              })
            }
          >
            {copied ? copiedLabel : copyLabel}
          </button>
        </div>
      </div>
      {preview && failed && <PreviewUnavailable t={t} retry={() => setFailed(false)} />}
      {mode === "source" || spec === null ? (
        <pre className="sw-code-scroll p-3 text-xs">
          <code>{code}</code>
        </pre>
      ) : (
        <div className="p-3">
          <WebGenUiErrorBoundary
            resetKey={`${code}\0${incomplete ? "1" : "0"}`}
            fallback={(msg) => (
              <div className="text-xs text-danger">{t ? t("rich.renderError", { message: msg }) : msg}</div>
            )}
          >
            {renderWebSpecElement(spec, spec.root)}
          </WebGenUiErrorBoundary>
        </div>
      )}
    </div>
  );
}

function renderRichBlock(
  fenceKind: RichFenceKind,
  metastring: string,
  code: string,
  incomplete: boolean,
  copyLabel: string,
  copiedLabel: string,
  t?: WebTranslate,
): ReactNode {
  const tProp = t !== undefined ? { t } : {};
  if (fenceKind === "mermaid") {
    return (
      <WebMermaidCard code={code} incomplete={incomplete} copyLabel={copyLabel} copiedLabel={copiedLabel} {...tProp} />
    );
  }
  if (fenceKind === "spec") {
    return (
      <WebGenUiCard code={code} incomplete={incomplete} copyLabel={copyLabel} copiedLabel={copiedLabel} {...tProp} />
    );
  }
  return (
    <WebArtifactCard
      kind={fenceKind}
      metastring={metastring}
      code={code}
      incomplete={incomplete}
      copyLabel={copyLabel}
      copiedLabel={copiedLabel}
      {...tProp}
    />
  );
}

function PreviewUnavailable({ t, retry }: { t: WebTranslate | undefined; retry: () => void }) {
  return (
    <div role="status" className="flex items-center gap-2 py-1 text-xs text-warn">
      <span>{t?.("rich.loadFailed") ?? enUS["rich.loadFailed"]}</span>
      <button type="button" className="underline" onClick={retry}>
        {t?.("chat.retry") ?? enUS["chat.retry"]}
      </button>
    </div>
  );
}

const MarkdownSegment = memo(function MarkdownSegment({
  text,
  copyLabel,
  t,
}: {
  text: string;
  copyLabel: string;
  t: WebTranslate | undefined;
}) {
  const [math, setMath] = useState<typeof import("katex")>();
  const [failed, setFailed] = useState(false);
  const { html, hasMath } = useMemo(() => renderSafeMarkdown(text, copyLabel, math?.default), [text, copyLabel, math]);
  // Only the Markdown tokenizer knows whether a dollar sign is math, code or a price.
  useEffect(() => {
    if (!hasMath || math || failed) return;
    let active = true;
    void import("katex").then(
      (value) => {
        if (active) setMath(value);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [hasMath, math, failed]);
  return (
    <>
      {hasMath && failed && <PreviewUnavailable t={t} retry={() => setFailed(false)} />}
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: both source and rendered math go through renderSafeMarkdown's namespace-aware sanitizer. */}
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </>
  );
});

export const MarkdownView = memo(function MarkdownView({ content, copyLabel, copiedLabel, t }: MarkdownViewProps) {
  const segments = useMemo(() => splitRichMarkdownSegments(content), [content]);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (el === null) return;
    let alive = true;
    const timers = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>();

    const onClick = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const btn = target.closest<HTMLButtonElement>("button[data-copy-btn]");
      if (btn === null) return;
      const codeEl = btn.closest(".sw-code-wrap")?.querySelector("code.sw-code-block");
      const rawText = codeEl?.textContent ?? "";
      void copyTextWithFallback(rawText).then((ok) => {
        if (!alive || !ok || !btn.isConnected) return;
        const prev = timers.get(btn);
        if (prev !== undefined) clearTimeout(prev);
        btn.textContent = copiedLabel;
        const timer = setTimeout(() => {
          timers.delete(btn);
          if (alive && btn.isConnected) {
            btn.textContent = copyLabel;
          }
        }, 1400);
        timers.set(btn, timer);
      });
    };

    el.addEventListener("click", onClick);
    return () => {
      alive = false;
      el.removeEventListener("click", onClick);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, [copyLabel, copiedLabel]);

  return (
    <div ref={containerRef} className="typeset sw-md">
      {segments.map((seg, idx) =>
        seg.kind === "markdown" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: ordered Markdown segments.
          <MarkdownSegment key={idx} text={seg.text} copyLabel={copyLabel} t={t} />
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: ordered rich fence blocks.
          <div key={idx}>
            {renderRichBlock(seg.fenceKind, seg.metastring, seg.code, seg.incomplete, copyLabel, copiedLabel, t)}
          </div>
        ),
      )}
    </div>
  );
});
