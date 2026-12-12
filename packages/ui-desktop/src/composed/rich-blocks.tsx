// Rich interactive Markdown blocks: offline KaTeX display math fences, lazy dark/light Mermaid diagrams
// with serialized rendering + zoom lightbox + SVG download, and strictly sandboxed opaque-origin HTML/SVG Artifacts.

import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
} from "@sokami/ui-desktop/components/code-block";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@sokami/ui-desktop/components/dialog";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useArtifactRelease, useArtifactStage } from "@sokami/ui-desktop/composed/ui-provider";
import { useRootDark } from "@sokami/ui-desktop/hooks/use-root-dark";
import {
  type ArtifactDescriptor,
  type ArtifactKind,
  type ArtifactRuntimeError,
  artifactIframeSandbox,
  buildArtifactFilename,
  buildArtifactSrcDoc,
  parseArtifactErrorMessage,
  parseArtifactHeightMessage,
  resolveArtifactTitle,
  shouldAutoPreviewArtifact,
  stripUnsafeSvgMarkup,
} from "@sokami/ui-desktop/lib/artifact-sandbox";
import { cn } from "@sokami/ui-desktop/lib/utils";
import katex from "katex";
import {
  CircleAlert,
  Code2,
  Download,
  Eye,
  GitFork,
  Maximize2,
  PanelRightOpen,
  RotateCcw,
  Sigma,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";

export interface RichBlockLabels {
  readonly preview: string;
  readonly source: string;
  readonly zoom: string;
  readonly zoomIn: string;
  readonly zoomOut: string;
  readonly zoomReset: string;
  readonly close: string;
  readonly refresh: string;
  readonly download: string;
  readonly openInWorkbench: string;
  readonly rendering: string;
  readonly renderError: (message: string) => string;
  readonly copyCode: string;
  readonly copied: string;
  readonly copyCodeStreaming: string;
  readonly mathTitle: string;
  readonly mermaidTitle: string;
  readonly htmlTitle: string;
  readonly svgTitle: string;
  readonly genUiTitle?: string;
  readonly sandboxBadge: string;
}

/** Shared strict KaTeX options: `trust: false` and bounded macro expansion prevent XSS & LaTeX macro bombs. */
export const STRICT_KATEX_OPTIONS = {
  throwOnError: false,
  strict: "ignore" as const,
  trust: false,
  maxExpand: 1000,
  maxSize: 50,
};

// Serialize Mermaid initialization + rendering because `mermaid.initialize` mutates singleton theme state.
let mermaidQueue: Promise<unknown> = Promise.resolve();
let mermaidSeq = 1;

async function renderMermaidSerialized(source: string, dark: boolean, isCancelled: () => boolean): Promise<string> {
  const run = async (): Promise<string> => {
    if (isCancelled()) return "";
    const mod = await import("mermaid");
    if (isCancelled()) return "";
    const mermaid = mod.default;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      // Lock down directive keys so `%%{init:...}%%` in diagram source cannot weaken security or inject CSS/fonts.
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
      fontFamily: 'var(--sokami-font-sans, "Geist Variable", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif)',
      flowchart: { useMaxWidth: true },
      sequence: { useMaxWidth: true },
    });
    const id = `sokami-mmd-${mermaidSeq++}`;
    const { svg } = await mermaid.render(id, source);
    const cleaned = sanitizeRenderedSvg(svg);
    if (cleaned === "") {
      throw new Error("Sanitized SVG output was rejected as unsafe or malformed.");
    }
    return cleaned;
  };
  const next = mermaidQueue.then(run, run);
  mermaidQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

const ALLOWED_SVG_ELEMENTS = new Set([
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

const URL_REF_SVG_ATTRS = new Set([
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
  // Reject CSS backslash escapes so obfuscated `\75 rl(...)` / `ex\70 ression(...)` cannot bypass checks.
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
  const urlMatches = lower.matchAll(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/g);
  for (const m of urlMatches) {
    const target = (m[2] ?? "").trim();
    if (!target.startsWith("#")) return false;
  }
  if (/url\s*\(\s*['"]?\s*(?!#)/u.test(lower)) return false;
  return true;
}

function isSafeInlineStyle(raw: string): boolean {
  return isSafeCssText(raw);
}

/** Fail-closed XML DOM sanitizer for inline Mermaid SVG injection using strict namespace, tag, and attribute allowlists. */
export function sanitizeRenderedSvg(rawSvg: string): string {
  const stripped = stripUnsafeSvgMarkup(rawSvg);
  if (typeof DOMParser === "undefined" || typeof XMLSerializer === "undefined") {
    return "";
  }
  try {
    const doc = new DOMParser().parseFromString(stripped, "image/svg+xml");
    if (doc.getElementsByTagName("parsererror").length > 0 || doc.querySelector("parsererror") !== null) {
      return "";
    }
    const root = doc.documentElement;
    if (root === null || root.localName.toLowerCase() !== "svg" || root.namespaceURI !== SVG_NAMESPACE) {
      return "";
    }
    // Recursively strip XML comments (8), processing instructions (7), and CDATA sections (4).
    const stripUnsafeNodes = (parent: Node): void => {
      for (const child of [...parent.childNodes]) {
        if (child.nodeType === 4 || child.nodeType === 7 || child.nodeType === 8) {
          child.parentNode?.removeChild(child);
        } else if (child.nodeType === 1) {
          stripUnsafeNodes(child);
        }
      }
    };
    stripUnsafeNodes(root);

    const allElements = [root, ...root.getElementsByTagName("*")];
    for (const el of allElements) {
      if (el !== root && el.parentNode === null) continue;
      const local = el.localName.toLowerCase();
      if (el.namespaceURI !== SVG_NAMESPACE || !ALLOWED_SVG_ELEMENTS.has(local)) {
        el.remove();
        continue;
      }
      if (local === "style") {
        const cssText = (el.textContent ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
        if (!isSafeCssText(cssText)) {
          el.remove();
          continue;
        }
        if (cssText !== el.textContent) {
          el.textContent = cssText;
        }
        // Intentionally fall through to scrub attributes on `<style>` (e.g. `onload`, `onclick`, `style`).
      }
      if (local === "use") {
        let hasExternal = false;
        for (const attr of [...el.attributes]) {
          if (attr.localName.toLowerCase() === "href" && !isSafeFragmentHref(attr.value)) {
            hasExternal = true;
            break;
          }
        }
        if (hasExternal) {
          el.remove();
          continue;
        }
      }
      for (const attr of [...el.attributes]) {
        const localAttr = attr.localName.toLowerCase();
        const isAriaOrData = localAttr.startsWith("aria-") || localAttr.startsWith("data-");
        if (localAttr.startsWith("on") || (!isAriaOrData && !ALLOWED_SVG_ATTRS.has(localAttr))) {
          el.removeAttributeNode(attr);
          continue;
        }
        if (local === "a" && (localAttr === "target" || localAttr === "download" || localAttr === "ping")) {
          el.removeAttributeNode(attr);
          continue;
        }
        if (localAttr === "href") {
          if (!isSafeFragmentHref(attr.value)) {
            el.removeAttributeNode(attr);
          }
        } else if (localAttr === "style" && !isSafeInlineStyle(attr.value)) {
          el.removeAttributeNode(attr);
        } else if (URL_REF_SVG_ATTRS.has(localAttr) && !isSafeCssText(attr.value)) {
          el.removeAttributeNode(attr);
        }
      }
    }
    return new XMLSerializer().serializeToString(root);
  } catch {
    return "";
  }
}

function generateArtifactToken(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `art:${globalThis.crypto.randomUUID()}`;
  }
  return `art:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function triggerBrowserDownload(filename: string, content: string, mime: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface ArtifactFrameProps {
  readonly kind: ArtifactKind;
  readonly code: string;
  readonly title: string;
  readonly dark: boolean;
  readonly canvasTheme?: "auto" | "light" | "dark";
  readonly allowExternal?: boolean;
  readonly reloadKey?: number;
  /** When `true`, fills parent container height instead of auto-sizing via `postMessage`. */
  readonly fill?: boolean;
  readonly minHeight?: number;
  readonly maxHeight?: number;
  /** Optional callback invoked when the sandboxed HTML artifact throws an uncaught runtime error. */
  readonly onRuntimeError?: (error: ArtifactRuntimeError) => void;
  readonly className?: string;
}

/** Opaque-origin sandboxed `<iframe>` (`sandbox=""` for SVG, `sandbox="allow-scripts allow-forms"` for HTML — NEVER `allow-same-origin`). */
export function ArtifactFrame({
  kind,
  code,
  title,
  dark,
  canvasTheme = "auto",
  allowExternal = false,
  reloadKey = 0,
  fill = false,
  minHeight = 160,
  maxHeight = 620,
  onRuntimeError,
  className,
}: ArtifactFrameProps) {
  const stageArtifact = useArtifactStage();
  const releaseArtifact = useArtifactRelease();
  // biome-ignore lint/correctness/useExhaustiveDependencies: regenerate fresh random token on every explicit reload/content swap.
  const token = useMemo(() => generateArtifactToken(), [kind, code, reloadKey]);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onRuntimeErrorRef = useRef(onRuntimeError);
  onRuntimeErrorRef.current = onRuntimeError;
  const [height, setHeight] = useState(kind === "svg" ? 260 : 300);
  const [stagedUrl, setStagedUrl] = useState<string | null>(null);
  const [stagePending, setStagePending] = useState(stageArtifact !== null);
  const [stageError, setStageError] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset cached auto-height whenever content or reloadKey changes.
  useEffect(() => {
    setHeight(kind === "svg" ? 260 : 300);
  }, [kind, code, reloadKey]);

  const effectiveExternal = kind === "html" && allowExternal;
  const srcDoc = useMemo(
    () =>
      buildArtifactSrcDoc({
        kind,
        code,
        token,
        dark,
        canvasTheme,
        allowExternal: effectiveExternal,
        reportHeight: kind === "html" && !fill,
      }),
    [kind, code, token, dark, canvasTheme, effectiveExternal, fill],
  );

  // In Electron desktop, stage via `sokami-artifact://` so an authoritative HTTP CSP header governs the iframe
  // without inheriting the parent renderer's `script-src 'self'` (which blocks inline scripts in `about:srcdoc`).
  useEffect(() => {
    if (stageArtifact === null) {
      setStagedUrl(null);
      setStageError(null);
      setStagePending(false);
      return;
    }
    let cancelled = false;
    let activeUrl: string | null = null;
    // P1-6: Immediately clear previous stagedUrl so disabling `allowExternal` NEVER remounts the old URL!
    setStagedUrl(null);
    setStageError(null);
    setStagePending(true);
    void stageArtifact({ html: srcDoc, kind, allowExternal: effectiveExternal }).then(
      (url) => {
        if (cancelled) {
          if (url !== null && releaseArtifact !== null) {
            void releaseArtifact(url).catch(() => {});
          }
          return;
        }
        activeUrl = url;
        setStagedUrl(url);
        setStagePending(false);
      },
      (err: unknown) => {
        if (cancelled) return;
        setStagedUrl(null);
        setStageError(err instanceof Error ? err.message : "Failed to stage sandboxed artifact preview.");
        setStagePending(false);
      },
    );
    return () => {
      cancelled = true;
      if (activeUrl !== null && releaseArtifact !== null) {
        const toRelease = activeUrl;
        activeUrl = null;
        void releaseArtifact(toRelease).catch(() => {});
      }
    };
  }, [stageArtifact, releaseArtifact, srcDoc, kind, effectiveExternal]);

  useEffect(() => {
    if (kind !== "html") return;
    const onMessage = (event: MessageEvent): void => {
      const win = iframeRef.current?.contentWindow;
      if (win === null || win === undefined || event.source !== win) return;
      if (!fill) {
        const next = parseArtifactHeightMessage(event.origin, event.data, token, minHeight, maxHeight);
        if (next !== null) {
          setHeight(next);
          return;
        }
      }
      const err = parseArtifactErrorMessage(event.origin, event.data, token);
      if (err !== null) {
        onRuntimeErrorRef.current?.(err);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [fill, kind, token, minHeight, maxHeight]);

  // P2-8: Surface explicit staging errors instead of silently degrading to CSP-restricted `srcDoc`.
  if (stageError !== null) {
    return (
      <div
        className={cn("flex w-full items-center justify-center bg-background p-4", fill ? "h-full" : "", className)}
        style={fill ? undefined : { minHeight: `${Math.min(height, 160)}px` }}
      >
        <Alert variant="destructive" className="max-w-lg">
          <CircleAlert aria-hidden="true" />
          <AlertDescription className="text-xs break-words">{stageError}</AlertDescription>
        </Alert>
      </div>
    );
  }

  if (stagePending && stagedUrl === null) {
    return (
      <div
        className={cn("flex w-full items-center justify-center bg-background", fill ? "h-full" : "", className)}
        style={fill ? undefined : { height: `${height}px` }}
      >
        <Spinner className="size-4 text-muted-foreground" />
      </div>
    );
  }

  return (
    <iframe
      key={`${reloadKey}:${stagedUrl ?? "srcdoc"}`}
      ref={iframeRef}
      title={title}
      sandbox={artifactIframeSandbox(kind)}
      {...(stagedUrl !== null ? { src: stagedUrl } : { srcDoc })}
      referrerPolicy="no-referrer"
      className={cn("block w-full border-0 bg-background", fill ? "h-full" : "", className)}
      style={fill ? undefined : { height: `${height}px` }}
    />
  );
}

interface ZoomLightboxProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly labels: RichBlockLabels;
  readonly extraActions?: ReactNode;
  readonly children: (zoom: number) => ReactNode;
}

function ZoomLightbox({ open, onOpenChange, title, labels, extraActions, children }: ZoomLightboxProps) {
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    if (open) setZoom(1);
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton
        closeLabel={labels.close}
        className="flex h-[85vh] max-w-[90vw] flex-col gap-3 sm:max-w-[90vw]"
      >
        <DialogHeader className="flex-row items-center justify-between gap-2 pr-8">
          <DialogTitle className="truncate text-sm">{title}</DialogTitle>
          <div className="flex items-center gap-1">
            <IconActionButton
              tooltip={labels.zoomOut}
              size="icon-sm"
              onClick={() => setZoom((z) => Math.max(0.25, Math.round((z - 0.25) * 100) / 100))}
            >
              <ZoomOut className="size-3.5" aria-hidden="true" />
            </IconActionButton>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-label={labels.zoomReset}
              className="min-w-12 font-mono text-xs tabular-nums"
              onClick={() => setZoom(1)}
            >
              {`${Math.round(zoom * 100)}%`}
            </Button>
            <IconActionButton
              tooltip={labels.zoomIn}
              size="icon-sm"
              onClick={() => setZoom((z) => Math.min(3, Math.round((z + 0.25) * 100) / 100))}
            >
              <ZoomIn className="size-3.5" aria-hidden="true" />
            </IconActionButton>
            {extraActions}
          </div>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-muted/20 p-6">
          <div className="flex min-h-full min-w-full items-center justify-center">{children(zoom)}</div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface MermaidBlockProps {
  readonly code: string;
  readonly isIncomplete: boolean;
  readonly quiet: boolean;
  readonly title?: string;
  readonly labels: RichBlockLabels;
  readonly onCopy: (text: string) => Promise<boolean>;
  readonly onDownload?: (filename: string, content: string, mime: string) => void;
  readonly renderSource: () => ReactNode;
}

/** Lazy-loaded dark/light-synced Mermaid diagram block with source toggle, lightbox zoom, and SVG export. */
export function MermaidBlock({
  code,
  isIncomplete,
  quiet,
  title,
  labels,
  onCopy,
  onDownload,
  renderSource,
}: MermaidBlockProps) {
  const dark = useRootDark();
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    if (isIncomplete || code.trim() === "") {
      setSvg(null);
      setError(null);
      setRendering(false);
      return;
    }
    let cancelled = false;
    setRendering(true);
    setError(null);
    void renderMermaidSerialized(code, dark, () => cancelled).then(
      (rendered) => {
        if (cancelled) return;
        setSvg(rendered === "" ? null : rendered);
        setError(null);
        setRendering(false);
      },
      (err: unknown) => {
        if (cancelled) return;
        setSvg(null);
        setError(err instanceof Error ? err.message : String(err));
        setRendering(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [code, dark, isIncomplete]);

  if (isIncomplete) {
    return <>{renderSource()}</>;
  }

  const displayTitle = title ?? labels.mermaidTitle;
  const btnSize = quiet ? "icon-xs" : "icon-sm";
  const handleDownloadSvg = (): void => {
    if (svg === null) return;
    const filename = buildArtifactFilename(displayTitle, "svg");
    if (onDownload !== undefined) onDownload(filename, svg, "image/svg+xml;charset=utf-8");
    else triggerBrowserDownload(filename, svg, "image/svg+xml;charset=utf-8");
  };

  return (
    <>
      <CodeBlock size={quiet ? "sm" : "default"} data-rich-block="mermaid" className="my-3">
        <CodeBlockHeader>
          <CodeBlockTitle>
            <GitFork aria-hidden="true" />
            <span>{displayTitle}</span>
          </CodeBlockTitle>
          <CodeBlockActions>
            <IconActionButton
              tooltip={mode === "preview" ? labels.source : labels.preview}
              size={btnSize}
              aria-pressed={mode === "source"}
              onClick={() => setMode((m) => (m === "preview" ? "source" : "preview"))}
            >
              {mode === "preview" ? (
                <Code2 className="size-3.5" aria-hidden="true" />
              ) : (
                <Eye className="size-3.5" aria-hidden="true" />
              )}
            </IconActionButton>
            {svg !== null ? (
              <>
                <IconActionButton tooltip={labels.zoom} size={btnSize} onClick={() => setLightboxOpen(true)}>
                  <Maximize2 className="size-3.5" aria-hidden="true" />
                </IconActionButton>
                <IconActionButton tooltip={labels.download} size={btnSize} onClick={handleDownloadSvg}>
                  <Download className="size-3.5" aria-hidden="true" />
                </IconActionButton>
              </>
            ) : null}
            <CodeBlockCopyButton
              value={code}
              size={btnSize}
              copyLabel={labels.copyCode}
              copiedLabel={labels.copied}
              disabledLabel={labels.copyCodeStreaming}
              onCopyText={onCopy}
            />
          </CodeBlockActions>
        </CodeBlockHeader>
        {mode === "source" ? (
          <div className="[&_[data-slot=code-block]]:my-0 [&_[data-slot=code-block]]:rounded-none [&_[data-slot=code-block]]:border-0 [&_[data-slot=code-block-header]]:hidden">
            {renderSource()}
          </div>
        ) : error !== null ? (
          <div className="flex flex-col gap-2 p-3">
            <Alert variant="destructive">
              <CircleAlert aria-hidden="true" />
              <AlertDescription className="text-xs break-words">{labels.renderError(error)}</AlertDescription>
            </Alert>
            <div className="[&_[data-slot=code-block]]:my-0">{renderSource()}</div>
          </div>
        ) : rendering && svg === null ? (
          <div className="flex min-h-28 items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
            <Spinner className="size-3.5" />
            <span>{labels.rendering}</span>
          </div>
        ) : svg !== null && !lightboxOpen ? (
          // biome-ignore lint/a11y/useSemanticElements: SVG content may include `<a>` nodes, so a `<button>` wrapper is invalid HTML.
          <div
            role="button"
            tabIndex={0}
            aria-label={labels.zoom}
            onClick={(e) => {
              const anchor = (e.target as Element | null)?.closest("a");
              if (anchor !== null) {
                // P2-2: Never let SVG `<a>` links navigate the main Electron renderer window.
                e.preventDefault();
                e.stopPropagation();
                return;
              }
              setLightboxOpen(true);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setLightboxOpen(true);
              }
            }}
            className="flex w-full cursor-zoom-in items-center justify-center overflow-x-auto bg-background/60 p-4 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/30 [&_svg]:max-h-[28rem] [&_svg]:max-w-full"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: Mermaid runs with `securityLevel: "strict"` and passes through fail-closed XML DOM `sanitizeRenderedSvg`.
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        ) : svg !== null ? (
          <div className="flex min-h-28 items-center justify-center bg-background/40 p-4 text-xs text-muted-foreground">
            {labels.zoom}
          </div>
        ) : null}
      </CodeBlock>

      {svg !== null ? (
        <ZoomLightbox
          open={lightboxOpen}
          onOpenChange={setLightboxOpen}
          title={displayTitle}
          labels={labels}
          extraActions={
            <IconActionButton tooltip={labels.download} size="icon-sm" onClick={handleDownloadSvg}>
              <Download className="size-3.5" aria-hidden="true" />
            </IconActionButton>
          }
        >
          {(zoom) => (
            // biome-ignore lint/a11y/noStaticElementInteractions: Defensive interceptor blocks navigation on sanitized Mermaid SVG links.
            <div
              className="origin-center transition-transform duration-150 [&_svg]:max-w-none"
              style={{ transform: `scale(${zoom})` }}
              onClick={(e) => {
                if ((e.target as Element | null)?.closest("a") !== null) {
                  e.preventDefault();
                  e.stopPropagation();
                }
              }}
              onKeyDown={(e) => {
                if ((e.key === "Enter" || e.key === " ") && (e.target as Element | null)?.closest("a") !== null) {
                  e.preventDefault();
                  e.stopPropagation();
                }
              }}
              // biome-ignore lint/security/noDangerouslySetInnerHtml: Mermaid output sanitized via `sanitizeRenderedSvg`.
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          )}
        </ZoomLightbox>
      ) : null}
    </>
  );
}

export interface MathFenceBlockProps {
  readonly code: string;
  readonly isIncomplete: boolean;
  readonly quiet: boolean;
  readonly title?: string;
  readonly labels: RichBlockLabels;
  readonly onCopy: (text: string) => Promise<boolean>;
  readonly renderSource: () => ReactNode;
}

/** Fenced `math`/`latex`/`tex` block rendered offline via KaTeX with source toggle, copy, and zoom lightbox. */
export function MathFenceBlock({
  code,
  isIncomplete,
  quiet,
  title,
  labels,
  onCopy,
  renderSource,
}: MathFenceBlockProps) {
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const renderedHtml = useMemo(() => {
    if (isIncomplete || code.trim() === "") return null;
    try {
      return katex.renderToString(code, { ...STRICT_KATEX_OPTIONS, displayMode: true });
    } catch {
      return null;
    }
  }, [code, isIncomplete]);

  if (isIncomplete || renderedHtml === null) {
    return <>{renderSource()}</>;
  }

  const displayTitle = title ?? labels.mathTitle;
  const btnSize = quiet ? "icon-xs" : "icon-sm";

  return (
    <>
      <CodeBlock size={quiet ? "sm" : "default"} data-rich-block="math" className="my-3">
        <CodeBlockHeader>
          <CodeBlockTitle>
            <Sigma aria-hidden="true" />
            <span>{displayTitle}</span>
          </CodeBlockTitle>
          <CodeBlockActions>
            <IconActionButton
              tooltip={mode === "preview" ? labels.source : labels.preview}
              size={btnSize}
              aria-pressed={mode === "source"}
              onClick={() => setMode((m) => (m === "preview" ? "source" : "preview"))}
            >
              {mode === "preview" ? (
                <Code2 className="size-3.5" aria-hidden="true" />
              ) : (
                <Eye className="size-3.5" aria-hidden="true" />
              )}
            </IconActionButton>
            <IconActionButton tooltip={labels.zoom} size={btnSize} onClick={() => setLightboxOpen(true)}>
              <Maximize2 className="size-3.5" aria-hidden="true" />
            </IconActionButton>
            <CodeBlockCopyButton
              value={code}
              size={btnSize}
              copyLabel={labels.copyCode}
              copiedLabel={labels.copied}
              disabledLabel={labels.copyCodeStreaming}
              onCopyText={onCopy}
            />
          </CodeBlockActions>
        </CodeBlockHeader>
        {mode === "source" ? (
          <div className="[&_[data-slot=code-block]]:my-0 [&_[data-slot=code-block]]:rounded-none [&_[data-slot=code-block]]:border-0 [&_[data-slot=code-block-header]]:hidden">
            {renderSource()}
          </div>
        ) : (
          <button
            type="button"
            aria-label={labels.zoom}
            onClick={() => setLightboxOpen(true)}
            className="w-full cursor-zoom-in overflow-x-auto bg-background/60 px-4 py-4 text-center text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: Generated strictly by KaTeX with `trust: false` and `maxExpand: 1000`.
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        )}
      </CodeBlock>

      <ZoomLightbox open={lightboxOpen} onOpenChange={setLightboxOpen} title={displayTitle} labels={labels}>
        {(zoom) => (
          <div
            className="origin-center text-foreground transition-transform duration-150"
            style={{ transform: `scale(${zoom})` }}
            // biome-ignore lint/security/noDangerouslySetInnerHtml: Generated strictly by KaTeX with `trust: false`.
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        )}
      </ZoomLightbox>
    </>
  );
}

export interface ArtifactCodeBlockProps {
  readonly kind: ArtifactKind;
  readonly code: string;
  readonly metastring?: string;
  readonly metaTitle?: string;
  readonly isIncomplete: boolean;
  readonly quiet: boolean;
  readonly labels: RichBlockLabels;
  readonly onCopy: (text: string) => Promise<boolean>;
  readonly onOpenArtifact?: (artifact: ArtifactDescriptor) => void;
  readonly onDownload?: (filename: string, content: string, mime: string) => void;
  readonly renderSource: () => ReactNode;
}

/** Interactive HTML/SVG artifact fence with opaque-origin sandbox preview, source toggle, dock-to-workbench, and download. */
export function ArtifactCodeBlock({
  kind,
  code,
  metastring,
  metaTitle,
  isIncomplete,
  quiet,
  labels,
  onCopy,
  onOpenArtifact,
  onDownload,
  renderSource,
}: ArtifactCodeBlockProps) {
  const dark = useRootDark();
  const autoPreview = useMemo(() => shouldAutoPreviewArtifact(kind, code, metastring), [kind, code, metastring]);
  const [userMode, setUserMode] = useState<"preview" | "source" | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);

  if (isIncomplete) {
    return <>{renderSource()}</>;
  }

  const mode = userMode ?? (autoPreview ? "preview" : "source");
  // P2-6: Pass empty fallback to workbench opener so untitled artifacts deduplicate and re-localize cleanly on locale switch.
  const explicitTitle = resolveArtifactTitle(kind, code, metaTitle, "");
  const title = explicitTitle !== "" ? explicitTitle : kind === "svg" ? labels.svgTitle : labels.htmlTitle;
  const btnSize = quiet ? "icon-xs" : "icon-sm";
  const mime = kind === "svg" ? "image/svg+xml;charset=utf-8" : "text/html;charset=utf-8";

  const handleDownload = (): void => {
    const filename = buildArtifactFilename(title, kind);
    if (onDownload !== undefined) onDownload(filename, code, mime);
    else triggerBrowserDownload(filename, code, mime);
  };

  return (
    <>
      <CodeBlock size={quiet ? "sm" : "default"} data-rich-block={`artifact-${kind}`} className="my-3">
        <CodeBlockHeader>
          <CodeBlockTitle>
            <Sparkles aria-hidden="true" />
            <span className="truncate">{title}</span>
            <Badge variant="outline" className="ml-1 font-mono text-xs uppercase">
              {kind}
            </Badge>
            {mode === "preview" ? (
              <Badge variant="secondary" className="text-xs font-normal">
                {labels.sandboxBadge}
              </Badge>
            ) : null}
          </CodeBlockTitle>
          <CodeBlockActions>
            <IconActionButton
              tooltip={mode === "preview" ? labels.source : labels.preview}
              size={btnSize}
              aria-pressed={mode === "preview"}
              onClick={() => setUserMode(mode === "preview" ? "source" : "preview")}
            >
              {mode === "preview" ? (
                <Code2 className="size-3.5" aria-hidden="true" />
              ) : (
                <Eye className="size-3.5" aria-hidden="true" />
              )}
            </IconActionButton>
            {mode === "preview" ? (
              <IconActionButton tooltip={labels.refresh} size={btnSize} onClick={() => setReloadKey((k) => k + 1)}>
                <RotateCcw className="size-3.5" aria-hidden="true" />
              </IconActionButton>
            ) : null}
            {onOpenArtifact !== undefined ? (
              <IconActionButton
                tooltip={labels.openInWorkbench}
                size={btnSize}
                onClick={() => onOpenArtifact({ kind, title: explicitTitle, code })}
              >
                <PanelRightOpen className="size-3.5" aria-hidden="true" />
              </IconActionButton>
            ) : null}
            <IconActionButton tooltip={labels.zoom} size={btnSize} onClick={() => setFullscreen(true)}>
              <Maximize2 className="size-3.5" aria-hidden="true" />
            </IconActionButton>
            <IconActionButton tooltip={labels.download} size={btnSize} onClick={handleDownload}>
              <Download className="size-3.5" aria-hidden="true" />
            </IconActionButton>
            <CodeBlockCopyButton
              value={code}
              size={btnSize}
              copyLabel={labels.copyCode}
              copiedLabel={labels.copied}
              disabledLabel={labels.copyCodeStreaming}
              onCopyText={onCopy}
            />
          </CodeBlockActions>
        </CodeBlockHeader>
        {mode === "preview" ? (
          <ArtifactFrame kind={kind} code={code} title={title} dark={dark} reloadKey={reloadKey} />
        ) : (
          <div className="[&_[data-slot=code-block]]:my-0 [&_[data-slot=code-block]]:rounded-none [&_[data-slot=code-block]]:border-0 [&_[data-slot=code-block-header]]:hidden">
            {renderSource()}
          </div>
        )}
      </CodeBlock>

      <Dialog open={fullscreen} onOpenChange={setFullscreen}>
        <DialogContent
          showCloseButton
          closeLabel={labels.close}
          className="flex h-[85vh] max-w-[92vw] flex-col gap-3 sm:max-w-[92vw]"
        >
          <DialogHeader className="flex-row items-center justify-between gap-2 pr-8">
            <DialogTitle className="flex items-center gap-2 truncate text-sm">
              <span className="truncate">{title}</span>
              <Badge variant="secondary" className="text-xs font-normal">
                {labels.sandboxBadge}
              </Badge>
            </DialogTitle>
            <div className="flex items-center gap-1">
              <IconActionButton tooltip={labels.refresh} size="icon-sm" onClick={() => setReloadKey((k) => k + 1)}>
                <RotateCcw className="size-3.5" aria-hidden="true" />
              </IconActionButton>
              {onOpenArtifact !== undefined ? (
                <IconActionButton
                  tooltip={labels.openInWorkbench}
                  size="icon-sm"
                  onClick={() => {
                    setFullscreen(false);
                    onOpenArtifact({ kind, title: explicitTitle, code });
                  }}
                >
                  <PanelRightOpen className="size-3.5" aria-hidden="true" />
                </IconActionButton>
              ) : null}
              <IconActionButton tooltip={labels.download} size="icon-sm" onClick={handleDownload}>
                <Download className="size-3.5" aria-hidden="true" />
              </IconActionButton>
            </div>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-hidden rounded-lg border border-border">
            <ArtifactFrame kind={kind} code={code} title={title} dark={dark} reloadKey={reloadKey} fill />
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
