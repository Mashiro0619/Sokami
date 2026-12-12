// Safe Markdown renderer powered by Streamdown + shadcn `CodeBlock` with incremental Shiki highlighting,
// CJK emphasis handling, no raw HTML, no external `<img>` loads, and strict http(s)/in-page link sanitization.

import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@sokami/ui-desktop/components/code-block";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@sokami/ui-desktop/components/context-menu";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@sokami/ui-desktop/components/hover-card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@sokami/ui-desktop/components/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { GenUiBlock } from "@sokami/ui-desktop/composed/genui-block";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import {
  ArtifactCodeBlock,
  MathFenceBlock,
  MermaidBlock,
  type RichBlockLabels,
  STRICT_KATEX_OPTIONS,
} from "@sokami/ui-desktop/composed/rich-blocks";
import { useRootDark } from "@sokami/ui-desktop/hooks/use-root-dark";
import { type ArtifactDescriptor, artifactKindForLanguage } from "@sokami/ui-desktop/lib/artifact-sandbox";
import {
  isShellFenceLanguage,
  parseCodeFenceMeta,
  shouldShowCodeLineNumbers,
  trimTrailingNewlines,
} from "@sokami/ui-desktop/lib/code-fence";
import {
  formatSafeDisplayUrl,
  isInPageLink,
  isSafeExternalWebUrl,
  isWebUrl,
  normalizeCitationUrl,
  plainLinks,
} from "@sokami/ui-desktop/lib/plain-links";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { cjk } from "@streamdown/cjk";
import { code as codeHighlighter, type HighlightOptions, type HighlightResult } from "@streamdown/code";
import { FileCode2, Globe, Terminal, WrapText } from "lucide-react";
import {
  type ComponentProps,
  type CSSProperties,
  createContext,
  isValidElement,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import rehypeKatex from "rehype-katex";
import remarkMath from "remark-math";
import {
  type Components,
  type ControlsConfig,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  type ExtraProps,
  type LinkSafetyConfig,
  type PluginConfig,
  Streamdown,
  type StreamdownProps,
  useIsCodeFenceIncomplete,
} from "streamdown";

export type { ArtifactDescriptor, ArtifactKind } from "@sokami/ui-desktop/lib/artifact-sandbox";

/** The `src` Streamdown hands to the image component while an image's Markdown is still arriving. */
const INCOMPLETE_IMAGE = "streamdown:incomplete-image";

// Fenced code blocks, Mermaid diagrams, and Artifacts are rendered by our own shadcn components;
// inline & display KaTeX math runs via `remark-math` + `rehype-katex` (`trust: false`, bundled offline CSS/fonts).
const PLUGINS: PluginConfig = { cjk };

const SHIKI_THEMES: HighlightOptions["themes"] = ["github-light", "github-dark"];

const REMARK_PLUGINS: NonNullable<StreamdownProps["remarkPlugins"]> = [
  ...Object.values(defaultRemarkPlugins),
  // Single `$` triggers false positives on coding prose (`$HOME and $PATH`, `$5 or $10`); keep `$$...$$` + fenced math/latex/tex.
  [remarkMath, { singleDollarTextMath: false }],
];

// Rehype helper: rewrite fenced ```` ```math ```` blocks (which have `language-math` WITHOUT `math-display` from `$$...$$`)
// before `rehype-katex` runs so they flow into our `MathFenceBlock` component with source toggle, copy, and zoom lightbox.
interface HastLikeNode {
  readonly type?: string;
  readonly tagName?: string;
  readonly properties?: { className?: unknown };
  readonly children?: readonly HastLikeNode[];
}

function preserveFencedMathPlugin() {
  const walk = (node: HastLikeNode, insidePre: boolean): void => {
    if (node.type === "element" && node.tagName === "code" && insidePre && node.properties !== undefined) {
      const cls = node.properties.className;
      if (Array.isArray(cls) && cls.includes("language-math") && !cls.includes("math-display")) {
        node.properties.className = cls.map((c) => (c === "language-math" ? "language-sokami-math" : c));
      }
      return;
    }
    const nextPre = node.type === "element" && node.tagName === "pre";
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child, nextPre);
    }
  };
  return (tree: HastLikeNode) => {
    walk(tree, false);
  };
}

// Extend `rehype-sanitize` only enough to preserve `remark-math`'s plain-text `code` classes (`language-math`,
// `math-inline`, `math-display`) so `rehype-katex` (strict `trust: false`) can run AFTER HTML sanitization.
function buildMathSafeRehypePlugins(): NonNullable<StreamdownProps["rehypePlugins"]> {
  const out: NonNullable<StreamdownProps["rehypePlugins"]> = [plainLinks];
  for (const [name, plugin] of Object.entries(defaultRehypePlugins)) {
    if (name === "raw") continue;
    if (name === "sanitize" && Array.isArray(plugin) && plugin.length >= 2) {
      const [fn, rawSchema, ...rest] = plugin;
      const schema = (rawSchema ?? {}) as { attributes?: Record<string, unknown[]> };
      const existingCodeAttrs = schema.attributes?.code ?? [];
      out.push([
        fn,
        {
          ...schema,
          attributes: {
            ...schema.attributes,
            code: [...existingCodeAttrs, ["className", "language-math", "math-inline", "math-display"]],
          },
        },
        ...rest,
      ] as (typeof out)[number]);
      continue;
    }
    out.push(plugin);
  }
  out.push(preserveFencedMathPlugin as (typeof out)[number]);
  out.push([rehypeKatex, STRICT_KATEX_OPTIONS]);
  return out;
}

const REHYPE_PLUGINS = buildMathSafeRehypePlugins();

// Links are opened by the caller's own handler; Streamdown's confirmation dialog is not used.
const LINK_SAFETY: LinkSafetyConfig = { enabled: false };

// Code blocks use shadcn `CodeBlock` controls directly; tables have no built-in controls.
const CONTROLS: ControlsConfig = { code: false, table: false };

const LINK =
  "rounded-sm text-link underline underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/30";

// Shared prose base built on official `shadcn/typeset` (zero-specificity `:where()`, append-safe streaming rhythm,
// automatic `[data-slot]` and `.not-typeset` opt-out for shadcn CodeBlock/Table and rich artifact blocks).
// `space-y-0` strips Streamdown's built-in `space-y-4` via tailwind-merge, while `my-[revert-layer]` hands vertical
// rhythm back down to `@layer components` (`typeset.css`).
const PROSE_BASE = cn(
  "typeset min-w-0 select-text space-y-0 [&>:not(:last-child):not(.not-typeset):not([data-slot])]:my-[revert-layer]",
  // The caret Streamdown puts after the text that is arriving blinks once a second.
  "[&>*:last-child]:after:animate-[caret-blink_1s_ease-out_infinite] [&>*:last-child]:after:motion-reduce:animate-none",
);

const PROSE_DEFAULT = "typeset-chat";
const PROSE_QUIET = "typeset-compact text-muted-foreground";

const defaultCopy = (text: string): Promise<boolean> => {
  if (typeof navigator === "undefined" || navigator.clipboard === undefined) {
    return Promise.resolve(false);
  }
  return navigator.clipboard.writeText(text).then(
    () => true,
    () => false,
  );
};

export type MarkdownLabelKey =
  | "i18n.markdown.openLink"
  | "i18n.markdown.openLinkInBrowser"
  | "i18n.markdown.copyLink"
  | "i18n.markdown.copyCode"
  | "i18n.markdown.copied"
  | "i18n.markdown.copyCodeStreaming"
  | "i18n.markdown.wrapCode"
  | "i18n.markdown.unwrapCode"
  | "i18n.markdown.imagePending"
  | "i18n.markdown.image"
  | "i18n.markdown.preview"
  | "i18n.markdown.source"
  | "i18n.markdown.zoom"
  | "i18n.markdown.zoomIn"
  | "i18n.markdown.zoomOut"
  | "i18n.markdown.zoomReset"
  | "i18n.markdown.close"
  | "i18n.markdown.refresh"
  | "i18n.markdown.download"
  | "i18n.markdown.openInWorkbench"
  | "i18n.markdown.rendering"
  | "i18n.markdown.renderError"
  | "i18n.markdown.mathTitle"
  | "i18n.markdown.mermaidTitle"
  | "i18n.markdown.htmlTitle"
  | "i18n.markdown.svgTitle"
  | "i18n.markdown.sandboxBadge";

export interface MarkdownLabels extends RichBlockLabels {
  readonly openLink: string;
  readonly openLinkInBrowser: string;
  readonly copyLink: string;
  readonly wrapCode: string;
  readonly unwrapCode: string;
  readonly imagePending: string;
  readonly image: (label: string) => string;
}

/** Builds `MarkdownLabels` from any translator covering the shared `i18n.markdown.*` keys. */
export function markdownLabels(
  t: (key: MarkdownLabelKey, params?: { readonly label: string } | { readonly message: string }) => string,
): MarkdownLabels {
  return {
    openLink: t("i18n.markdown.openLink"),
    openLinkInBrowser: t("i18n.markdown.openLinkInBrowser"),
    copyLink: t("i18n.markdown.copyLink"),
    copyCode: t("i18n.markdown.copyCode"),
    copied: t("i18n.markdown.copied"),
    copyCodeStreaming: t("i18n.markdown.copyCodeStreaming"),
    wrapCode: t("i18n.markdown.wrapCode"),
    unwrapCode: t("i18n.markdown.unwrapCode"),
    imagePending: t("i18n.markdown.imagePending"),
    image: (label) => t("i18n.markdown.image", { label }),
    preview: t("i18n.markdown.preview"),
    source: t("i18n.markdown.source"),
    zoom: t("i18n.markdown.zoom"),
    zoomIn: t("i18n.markdown.zoomIn"),
    zoomOut: t("i18n.markdown.zoomOut"),
    zoomReset: t("i18n.markdown.zoomReset"),
    close: t("i18n.markdown.close"),
    refresh: t("i18n.markdown.refresh"),
    download: t("i18n.markdown.download"),
    openInWorkbench: t("i18n.markdown.openInWorkbench"),
    rendering: t("i18n.markdown.rendering"),
    renderError: (message) => t("i18n.markdown.renderError", { message }),
    mathTitle: t("i18n.markdown.mathTitle"),
    mermaidTitle: t("i18n.markdown.mermaidTitle"),
    htmlTitle: t("i18n.markdown.htmlTitle"),
    svgTitle: t("i18n.markdown.svgTitle"),
    sandboxBadge: t("i18n.markdown.sandboxBadge"),
  };
}

export interface MarkdownCitation {
  readonly url: string;
  readonly displayUrl?: string;
  readonly host: string;
  readonly title?: string;
  readonly snippet?: string;
}

const InsideLinkContext = createContext(false);

interface MarkdownContextValue {
  readonly labels: MarkdownLabels;
  readonly quiet: boolean;
  readonly citations: ReadonlyMap<string, MarkdownCitation> | undefined;
  readonly onOpenExternal: ((url: string) => void) | undefined;
  readonly onOpenInBrowser: ((url: string) => void) | undefined;
  readonly onOpenArtifact: ((artifact: ArtifactDescriptor) => void) | undefined;
  readonly onDownloadArtifact: ((filename: string, content: string, mime: string) => void) | undefined;
  readonly onCopy: (text: string) => Promise<boolean>;
}

const MarkdownContext = createContext<MarkdownContextValue | null>(null);

function useMarkdownContext(): MarkdownContextValue {
  const value = useContext(MarkdownContext);
  if (value === null) throw new Error("MarkdownContext is missing");
  return value;
}

function lookupCitation(
  citations: ReadonlyMap<string, MarkdownCitation> | undefined,
  href: string,
): MarkdownCitation | undefined {
  if (citations === undefined || citations.size === 0) return undefined;
  const direct = citations.get(href);
  if (direct !== undefined) return direct;
  const normalized = normalizeCitationUrl(href);
  if (normalized === null) return undefined;
  const matched = citations.get(normalized);
  if (matched !== undefined) return matched;
  for (const [key, value] of citations.entries()) {
    if (normalizeCitationUrl(key) === normalized) return value;
  }
  return undefined;
}

interface WebLinkProps {
  readonly href: string;
  readonly children: ReactNode;
  readonly labels: MarkdownLabels;
  readonly citation?: MarkdownCitation | undefined;
  readonly onOpenExternal: ((url: string) => void) | undefined;
  readonly onOpenInBrowser: ((url: string) => void) | undefined;
  readonly onCopy: (text: string) => Promise<boolean>;
}

/** A link to a web address: renders an official `HoverCard` citation pill when matched to a fetched source. */
function WebLink({ href, children, labels, citation, onOpenExternal, onOpenInBrowser, onCopy }: WebLinkProps) {
  const [hoverOpen, setHoverOpen] = useState(false);
  const isSafeUrl = isSafeExternalWebUrl(href);
  const canOpenExternal = onOpenExternal !== undefined && isSafeUrl;
  const canOpenInBrowser = onOpenInBrowser !== undefined && isSafeUrl;
  const safeDisplayUrl = citation?.displayUrl ?? formatSafeDisplayUrl(citation?.url ?? href);
  const safeHrefLabel = formatSafeDisplayUrl(href);

  const citationPillClass =
    "inline rounded-2xl border border-border/80 bg-muted/70 px-2 py-0.5 text-xs font-medium text-foreground no-underline box-decoration-clone transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/30";

  const triggerElement = canOpenExternal ? (
    // The address is real; the click hands it to the system browser instead of navigating this window.
    // biome-ignore lint/a11y/useAnchorContent: Base UI Trigger injects children via `render` prop cloning.
    <a
      href={href}
      className={citation !== undefined ? cn(citationPillClass, "hover:bg-muted") : LINK}
      onClick={(event) => {
        event.preventDefault();
        onOpenExternal(href);
      }}
    />
  ) : canOpenInBrowser ? (
    // biome-ignore lint/a11y/useAnchorContent: Base UI Trigger injects children via `render` prop cloning.
    <a
      href={href}
      className={citation !== undefined ? cn(citationPillClass, "hover:bg-muted") : LINK}
      onClick={(event) => {
        event.preventDefault();
        onOpenInBrowser(href);
      }}
    />
  ) : (
    <span
      // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard-focusable trigger for read-only URL preview.
      tabIndex={0}
      className={
        citation !== undefined
          ? cn(citationPillClass, "cursor-default")
          : "cursor-default rounded-sm underline decoration-dotted underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
      }
    />
  );

  return (
    <InsideLinkContext.Provider value={true}>
      <ContextMenu
        onOpenChange={(next) => {
          if (next) setHoverOpen(false);
        }}
      >
        {/* The link's menu is its own: the menu of the turn around it stays closed. */}
        <ContextMenuTrigger
          render={<span />}
          className="select-text"
          onContextMenu={(event) => {
            event.stopPropagation();
            setHoverOpen(false);
          }}
        >
          {citation !== undefined ? (
            <HoverCard open={hoverOpen} onOpenChange={setHoverOpen}>
              <HoverCardTrigger render={triggerElement}>
                <Globe
                  className="mr-1 inline size-3 shrink-0 align-[-0.125em] text-muted-foreground"
                  aria-hidden="true"
                />
                {children}
              </HoverCardTrigger>
              <HoverCardContent side="top" align="start" className="not-typeset w-80 space-y-1.5 text-xs">
                <div className="flex items-center gap-1.5 text-muted-foreground">
                  <Globe className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate font-mono">{citation.host}</span>
                </div>
                {citation.title !== undefined ? (
                  <p className="text-sm leading-snug font-medium text-foreground">{citation.title}</p>
                ) : null}
                {citation.snippet !== undefined ? (
                  <p className="line-clamp-3 leading-relaxed text-muted-foreground">{citation.snippet}</p>
                ) : null}
                <p className="truncate font-mono text-muted-foreground">{safeDisplayUrl}</p>
              </HoverCardContent>
            </HoverCard>
          ) : (
            <Tooltip>
              <TooltipTrigger render={triggerElement}>{children}</TooltipTrigger>
              <TooltipContent className="break-all">{safeHrefLabel}</TooltipContent>
            </Tooltip>
          )}
        </ContextMenuTrigger>
        <ContextMenuContent className="w-auto min-w-44">
          {canOpenInBrowser ? (
            <ContextMenuItem onClick={() => onOpenInBrowser(href)}>{labels.openLinkInBrowser}</ContextMenuItem>
          ) : null}
          {canOpenExternal ? (
            <ContextMenuItem onClick={() => onOpenExternal(href)}>{labels.openLink}</ContextMenuItem>
          ) : null}
          <ContextMenuItem onClick={() => void onCopy(safeHrefLabel)}>{labels.copyLink}</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </InsideLinkContext.Provider>
  );
}

type HighlightedToken = HighlightResult["tokens"][number][number];

interface HighlightedSnapshot {
  readonly code: string;
  readonly language: string;
  readonly tokens: HighlightResult["tokens"];
}

function extractCodeText(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(extractCodeText).join("");
  if (isValidElement(children) && typeof children.props === "object" && children.props !== null) {
    const props = children.props as { children?: ReactNode };
    if ("children" in props) return extractCodeText(props.children);
  }
  return "";
}

function joinTokens(tokens: readonly HighlightedToken[]): string {
  let out = "";
  for (const token of tokens) out += token.content;
  return out;
}

/**
 * Returns highlighted tokens for `rawLine` when available, reusing unchanged prefix lines during streaming
 * so already-completed lines never flash unstyled while Shiki highlights the newly arriving line.
 */
function resolveHighlightedLine(
  snapshot: HighlightedSnapshot | null,
  language: string,
  codeText: string,
  index: number,
  rawLine: string,
): readonly HighlightedToken[] | null {
  if (snapshot === null || language === "" || snapshot.language !== language) return null;
  const line = snapshot.tokens[index];
  if (line === undefined) return null;
  if (snapshot.code === codeText) return line;
  return joinTokens(line) === rawLine ? line : null;
}

function tokenStyle(token: HighlightedToken, dark: boolean): CSSProperties | undefined {
  const htmlStyle = token.htmlStyle;
  const rawColor = dark ? (htmlStyle?.["--shiki-dark"] ?? token.color) : (htmlStyle?.color ?? token.color);
  // Raise `github-light` comment color (#6e7781, 4.19:1 on `bg-muted`) to #57606a (5.86:1) for WCAG AA.
  const color = !dark && rawColor?.toLowerCase() === "#6e7781" ? "#57606a" : rawColor;
  const italic = token.fontStyle !== undefined && (token.fontStyle & 1) !== 0;
  const bold = token.fontStyle !== undefined && (token.fontStyle & 2) !== 0;
  const underline = token.fontStyle !== undefined && (token.fontStyle & 4) !== 0;
  const fontStyle = htmlStyle?.["font-style"] ?? (italic ? "italic" : undefined);
  const fontWeight = htmlStyle?.["font-weight"] ?? (bold ? 600 : undefined);
  const textDecoration = htmlStyle?.["text-decoration"] ?? (underline ? "underline" : undefined);

  if (color === undefined && fontStyle === undefined && fontWeight === undefined && textDecoration === undefined) {
    return undefined;
  }
  return {
    ...(color === undefined ? {} : { color }),
    ...(fontStyle === undefined ? {} : { fontStyle }),
    ...(fontWeight === undefined ? {} : { fontWeight }),
    ...(textDecoration === undefined ? {} : { textDecoration }),
  };
}

interface MarkdownCodeBlockProps {
  readonly codeText: string;
  readonly className: string | undefined;
  readonly metastring: string | undefined;
}

/** Fenced Markdown code block rendered with official shadcn `CodeBlock` and incremental Shiki highlighting. */
function MarkdownCodeBlock({ codeText, className, metastring }: MarkdownCodeBlockProps) {
  const { labels, quiet, onCopy } = useMarkdownContext();
  const dark = useRootDark();
  const isIncomplete = useIsCodeFenceIncomplete();
  const [wrap, setWrap] = useState(false);
  const [highlighted, setHighlighted] = useState<HighlightedSnapshot | null>(null);

  const meta = useMemo(() => parseCodeFenceMeta(className, metastring), [className, metastring]);
  const rawLines = useMemo(() => codeText.split("\n"), [codeText]);

  useEffect(() => {
    if (meta.language === "" || codeText === "") {
      setHighlighted(null);
      return;
    }
    let cancelled = false;
    const sync = codeHighlighter.highlight(
      {
        code: codeText,
        language: meta.language as HighlightOptions["language"],
        themes: SHIKI_THEMES,
        isIncomplete,
      },
      (result) => {
        if (!cancelled) {
          setHighlighted({ code: codeText, language: meta.language, tokens: result.tokens });
        }
      },
    );
    if (sync !== null) {
      setHighlighted({ code: codeText, language: meta.language, tokens: sync.tokens });
    }
    return () => {
      cancelled = true;
    };
  }, [codeText, meta.language, isIncomplete]);

  const headerLabel = meta.title ?? (meta.language !== "" ? meta.language : null);
  const showLineNumbers = shouldShowCodeLineNumbers(meta, rawLines.length, quiet);
  const baseStartLine = meta.startLine ?? 1;
  const wrapLabel = wrap ? labels.unwrapCode : labels.wrapCode;

  const actionButtonSize = quiet ? "icon-xs" : "icon-sm";
  const actions = (
    <>
      <IconActionButton
        tooltip={wrapLabel}
        size={actionButtonSize}
        aria-pressed={wrap}
        className={cn("rounded-full", wrap && "bg-foreground/10 text-foreground")}
        onClick={() => setWrap((prev) => !prev)}
      >
        <WrapText className="size-3.5" aria-hidden="true" />
      </IconActionButton>
      <CodeBlockCopyButton
        value={codeText}
        size={actionButtonSize}
        copyLabel={labels.copyCode}
        copiedLabel={labels.copied}
        disabledLabel={labels.copyCodeStreaming}
        disabled={isIncomplete}
        focusableWhenDisabled={isIncomplete}
        onCopyText={onCopy}
      />
    </>
  );

  return (
    <CodeBlock
      size={quiet ? "sm" : "default"}
      data-language={meta.language || undefined}
      data-incomplete={isIncomplete || undefined}
      className="my-3"
    >
      {headerLabel !== null ? (
        <CodeBlockHeader>
          <CodeBlockTitle>
            {isShellFenceLanguage(meta.language) ? <Terminal aria-hidden="true" /> : <FileCode2 aria-hidden="true" />}
            {headerLabel}
          </CodeBlockTitle>
          <CodeBlockActions>{actions}</CodeBlockActions>
        </CodeBlockHeader>
      ) : (
        <CodeBlockActions>{actions}</CodeBlockActions>
      )}
      <CodeBlockContent
        wrap={wrap}
        lineNumbers={showLineNumbers}
        {...(meta.startLine === undefined ? {} : { startLine: meta.startLine })}
        className={quiet ? "text-xs" : "text-code leading-relaxed"}
      >
        {rawLines.map((rawLine, index) => {
          const lineNumber = baseStartLine + index;
          const variant = meta.highlightedLines.has(lineNumber) ? "highlighted" : "default";
          const tokens = resolveHighlightedLine(highlighted, meta.language, codeText, index, rawLine);
          if (tokens === null) {
            return (
              <CodeBlockLine key={lineNumber} variant={variant}>
                {rawLine === "" ? undefined : rawLine}
              </CodeBlockLine>
            );
          }
          const isEmpty = tokens.length === 0 || (tokens.length === 1 && tokens[0]?.content === "");
          return (
            <CodeBlockLine key={lineNumber} variant={variant}>
              {isEmpty
                ? undefined
                : tokens.map((token) => (
                    <span key={`${lineNumber}:${token.offset}`} style={tokenStyle(token, dark)}>
                      {token.content}
                    </span>
                  ))}
            </CodeBlockLine>
          );
        })}
      </CodeBlockContent>
    </CodeBlock>
  );
}

type MarkdownCodeProps = ComponentProps<"code"> & ExtraProps & { "data-block"?: string };

function MarkdownCode({ node, className, children, "data-block": isBlock, ...rest }: MarkdownCodeProps) {
  const { labels, quiet, onCopy, onOpenArtifact, onDownloadArtifact } = useMarkdownContext();
  const isIncomplete = useIsCodeFenceIncomplete();
  if (isBlock === undefined) {
    return (
      <code
        data-streamdown="inline-code"
        className={cn(
          "rounded-[5px] bg-muted/85 px-[0.35em] py-[0.1em] font-mono text-[0.85em] leading-normal box-decoration-clone",
          className,
        )}
        {...rest}
      >
        {children}
      </code>
    );
  }
  const metastring = typeof node?.properties?.metastring === "string" ? node.properties.metastring : undefined;
  const codeText = trimTrailingNewlines(extractCodeText(children));
  const meta = parseCodeFenceMeta(className, metastring);
  const lang = meta.language.toLowerCase();
  // P2-7: Restore user-facing `language-math` when displaying source/streaming for `preserveFencedMathPlugin` blocks.
  const displayClassName =
    lang === "sokami-math" && typeof className === "string"
      ? className.replace(/\blanguage-sokami-math\b/gu, "language-math")
      : className;
  const renderSource = () => (
    <MarkdownCodeBlock codeText={codeText} className={displayClassName} metastring={metastring} />
  );

  if (lang === "mermaid") {
    return (
      <MermaidBlock
        code={codeText}
        isIncomplete={isIncomplete}
        quiet={quiet}
        {...(meta.title === null ? {} : { title: meta.title })}
        labels={labels}
        onCopy={onCopy}
        {...(onDownloadArtifact === undefined ? {} : { onDownload: onDownloadArtifact })}
        renderSource={renderSource}
      />
    );
  }
  if (lang === "math" || lang === "sokami-math" || lang === "latex" || lang === "tex") {
    return (
      <MathFenceBlock
        code={codeText}
        isIncomplete={isIncomplete}
        quiet={quiet}
        {...(meta.title === null ? {} : { title: meta.title })}
        labels={labels}
        onCopy={onCopy}
        renderSource={renderSource}
      />
    );
  }
  if (lang === "spec" || lang === "json-render" || lang === "genui") {
    return (
      <GenUiBlock
        code={codeText}
        isIncomplete={isIncomplete}
        quiet={quiet}
        {...(meta.title === null ? {} : { title: meta.title })}
        labels={labels}
        onCopy={onCopy}
        renderSource={renderSource}
      />
    );
  }
  const artifactKind = artifactKindForLanguage(lang);
  if (artifactKind !== null && !quiet) {
    return (
      <ArtifactCodeBlock
        kind={artifactKind}
        code={codeText}
        {...(metastring === undefined ? {} : { metastring })}
        {...(meta.title === null ? {} : { metaTitle: meta.title })}
        isIncomplete={isIncomplete}
        quiet={quiet}
        labels={labels}
        onCopy={onCopy}
        {...(onOpenArtifact === undefined ? {} : { onOpenArtifact })}
        {...(onDownloadArtifact === undefined ? {} : { onDownload: onDownloadArtifact })}
        renderSource={renderSource}
      />
    );
  }
  return renderSource();
}

function MarkdownLink({ href, children }: ComponentProps<"a"> & ExtraProps) {
  const { labels, citations, onOpenExternal, onOpenInBrowser, onCopy } = useMarkdownContext();
  // What is neither a web address nor a reference inside the message arrives here as text already
  // (see `plainLinks`); an address the later steps changed is shown the same way.
  if (typeof href !== "string") return <span>{children}</span>;
  if (isInPageLink(href)) {
    return (
      <a href={href} className={LINK}>
        {children}
      </a>
    );
  }
  if (!isWebUrl(href)) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard-focusable tooltip trigger for read-only link preview.
              tabIndex={0}
              className="cursor-default rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
            />
          }
        >
          {children}
        </TooltipTrigger>
        <TooltipContent className="break-all">{href}</TooltipContent>
      </Tooltip>
    );
  }
  return (
    <WebLink
      href={href}
      labels={labels}
      citation={lookupCitation(citations, href)}
      onOpenExternal={onOpenExternal}
      onOpenInBrowser={onOpenInBrowser}
      onCopy={onCopy}
    >
      {children}
    </WebLink>
  );
}

function MarkdownImage({ src, alt }: ComponentProps<"img"> & ExtraProps) {
  const { labels, onOpenExternal, onOpenInBrowser, onCopy } = useMarkdownContext();
  const insideLink = useContext(InsideLinkContext);
  // Never an `<img>`: loading an address from the model's output would send a request to any server.
  if (typeof src !== "string" || src === INCOMPLETE_IMAGE) {
    return <span>{labels.imagePending}</span>;
  }
  const label = labels.image(alt === undefined || alt === "" ? src : alt);
  // Avoid invalid nested `<a>` inside `<a>` and duplicate `onOpenExternal` calls for `[![alt](img)](url)`.
  if (insideLink || !isWebUrl(src)) return <span>{label}</span>;
  return (
    <WebLink
      href={src}
      labels={labels}
      onOpenExternal={onOpenExternal}
      onOpenInBrowser={onOpenInBrowser}
      onCopy={onCopy}
    >
      {label}
    </WebLink>
  );
}

function MarkdownTable({ className, node: _node, ...props }: ComponentProps<"table"> & ExtraProps) {
  return (
    <div className="not-typeset my-3 overflow-hidden rounded-2xl border border-border first:mt-0">
      <Table className={className} {...props} />
    </div>
  );
}

function MarkdownThead({ className, node: _node, ...props }: ComponentProps<"thead"> & ExtraProps) {
  return <TableHeader className={cn("bg-muted/40", className)} {...props} />;
}

function MarkdownTbody({ className, node: _node, ...props }: ComponentProps<"tbody"> & ExtraProps) {
  return <TableBody className={className} {...props} />;
}

function MarkdownTr({ className, node: _node, ...props }: ComponentProps<"tr"> & ExtraProps) {
  return <TableRow className={className} {...props} />;
}

function MarkdownTh({ className, node: _node, ...props }: ComponentProps<"th"> & ExtraProps) {
  return (
    <TableHead
      className={cn("h-9 min-w-[4.5rem] px-3 font-normal whitespace-nowrap text-foreground/85", className)}
      {...props}
    />
  );
}

function MarkdownTd({ className, node: _node, ...props }: ComponentProps<"td"> & ExtraProps) {
  return (
    <TableCell
      className={cn(
        "min-w-[4.5rem] px-3 py-2 align-top whitespace-normal first:[&>code:only-child]:whitespace-nowrap",
        className,
      )}
      {...props}
    />
  );
}

// Plain semantic overrides stripping Streamdown's built-in `@layer utilities` classes so zero-specificity
// `shadcn/typeset` (`@layer components`) governs heading scale, nested lists, blockquotes, and vertical rhythm.
function PlainH1({ node: _node, className: _c, ...props }: ComponentProps<"h1"> & ExtraProps) {
  return <h1 {...props} />;
}
function PlainH2({ node: _node, className: _c, ...props }: ComponentProps<"h2"> & ExtraProps) {
  return <h2 {...props} />;
}
function PlainH3({ node: _node, className: _c, ...props }: ComponentProps<"h3"> & ExtraProps) {
  return <h3 {...props} />;
}
function PlainH4({ node: _node, className: _c, ...props }: ComponentProps<"h4"> & ExtraProps) {
  return <h4 {...props} />;
}
function PlainH5({ node: _node, className: _c, ...props }: ComponentProps<"h5"> & ExtraProps) {
  return <h5 {...props} />;
}
function PlainH6({ node: _node, className: _c, ...props }: ComponentProps<"h6"> & ExtraProps) {
  return <h6 {...props} />;
}
function PlainP({ node: _node, className: _c, ...props }: ComponentProps<"p"> & ExtraProps) {
  return <p {...props} />;
}
function PlainUl({ node: _node, className: _c, ...props }: ComponentProps<"ul"> & ExtraProps) {
  return <ul {...props} />;
}
function PlainOl({ node: _node, className: _c, ...props }: ComponentProps<"ol"> & ExtraProps) {
  return <ol {...props} />;
}
function PlainLi({ node: _node, className: _c, ...props }: ComponentProps<"li"> & ExtraProps) {
  return <li {...props} />;
}
function PlainBlockquote({ node: _node, className: _c, ...props }: ComponentProps<"blockquote"> & ExtraProps) {
  return <blockquote {...props} />;
}
function PlainHr({ node: _node, className: _c, ...props }: ComponentProps<"hr"> & ExtraProps) {
  return <hr {...props} />;
}
function PlainStrong({ node: _node, className: _c, ...props }: ComponentProps<"strong"> & ExtraProps) {
  return <strong {...props} />;
}
function PlainSup({ node: _node, className: _c, ...props }: ComponentProps<"sup"> & ExtraProps) {
  return <sup {...props} />;
}
function PlainSub({ node: _node, className: _c, ...props }: ComponentProps<"sub"> & ExtraProps) {
  return <sub {...props} />;
}

const COMPONENTS: Components = {
  h1: PlainH1,
  h2: PlainH2,
  h3: PlainH3,
  h4: PlainH4,
  h5: PlainH5,
  h6: PlainH6,
  p: PlainP,
  ul: PlainUl,
  ol: PlainOl,
  li: PlainLi,
  blockquote: PlainBlockquote,
  hr: PlainHr,
  strong: PlainStrong,
  sup: PlainSup,
  sub: PlainSub,
  a: MarkdownLink,
  img: MarkdownImage,
  code: MarkdownCode,
  table: MarkdownTable,
  thead: MarkdownThead,
  tbody: MarkdownTbody,
  tr: MarkdownTr,
  th: MarkdownTh,
  td: MarkdownTd,
};

export interface MarkdownProps {
  readonly text: string;
  /** The text is still arriving: unfinished Markdown is closed for display. */
  readonly streaming: boolean;
  /** Smaller, compact typography & small code blocks; suppresses streaming caret. */
  readonly quiet?: boolean;
  readonly className?: string;
  readonly labels: MarkdownLabels;
  /** Optional turn-scoped fetched URL metadata enabling inline citation pill `HoverCard` previews. */
  readonly citations?: ReadonlyMap<string, MarkdownCitation>;
  /** Opens a web address in the system browser. */
  readonly onOpenExternal?: (url: string) => void;
  /** Optional handler to open a link inside the built-in isolated workbench browser. */
  readonly onOpenInBrowser?: (url: string) => void;
  /** Optional handler to dock an HTML/SVG artifact into the right workbench panel. */
  readonly onOpenArtifact?: (artifact: ArtifactDescriptor) => void;
  /** Optional native save-file handler for downloading HTML/SVG artifacts & Mermaid SVGs. */
  readonly onDownloadArtifact?: (filename: string, content: string, mime: string) => void;
  readonly onCopy?: (text: string) => Promise<boolean>;
}

/**
 * Renders safe offline Markdown (including KaTeX math, lazy Mermaid diagrams, and strictly sandboxed opaque-origin
 * HTML/SVG artifact previews): no raw inline HTML, no external `<img>` loads, and strict link sanitization.
 */
export const Markdown = memo(function Markdown({
  text,
  streaming,
  quiet = false,
  className,
  labels,
  citations,
  onOpenExternal,
  onOpenInBrowser,
  onOpenArtifact,
  onDownloadArtifact,
  onCopy = defaultCopy,
}: MarkdownProps) {
  const ctxValue = useMemo<MarkdownContextValue>(
    () => ({ labels, quiet, citations, onOpenExternal, onOpenInBrowser, onOpenArtifact, onDownloadArtifact, onCopy }),
    [labels, quiet, citations, onOpenExternal, onOpenInBrowser, onOpenArtifact, onDownloadArtifact, onCopy],
  );
  return (
    <MarkdownContext.Provider value={ctxValue}>
      <Streamdown
        className={cn(PROSE_BASE, quiet ? PROSE_QUIET : PROSE_DEFAULT, className)}
        components={COMPONENTS}
        plugins={PLUGINS}
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        linkSafety={LINK_SAFETY}
        controls={CONTROLS}
        // Neither code blocks nor tables are limited in height: the surrounding view controls scrolling.
        codeBlockMaxHeight={0}
        tableMaxHeight={0}
        lineNumbers={false}
        isAnimating={streaming}
        // Only text that is still arriving has its unfinished Markdown closed. A message that has ended is
        // rendered as it was written: closing it would show characters the model never produced.
        parseIncompleteMarkdown={streaming}
        {...(quiet ? {} : { caret: "block" as const })}
      >
        {text}
      </Streamdown>
    </MarkdownContext.Provider>
  );
});
