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
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@sokami/ui-desktop/components/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useRootDark } from "@sokami/ui-desktop/hooks/use-root-dark";
import {
  isShellFenceLanguage,
  parseCodeFenceMeta,
  shouldShowCodeLineNumbers,
  trimTrailingNewlines,
} from "@sokami/ui-desktop/lib/code-fence";
import { isInPageLink, isWebUrl, plainLinks } from "@sokami/ui-desktop/lib/plain-links";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { cjk } from "@streamdown/cjk";
import { code as codeHighlighter, type HighlightOptions, type HighlightResult } from "@streamdown/code";
import { FileCode2, Terminal, WrapText } from "lucide-react";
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
import {
  type Components,
  type ControlsConfig,
  defaultRehypePlugins,
  type ExtraProps,
  type LinkSafetyConfig,
  type PluginConfig,
  Streamdown,
  type StreamdownProps,
  useIsCodeFenceIncomplete,
} from "streamdown";

/** The `src` Streamdown hands to the image component while an image's Markdown is still arriving. */
const INCOMPLETE_IMAGE = "streamdown:incomplete-image";

// Fenced code blocks are rendered by our own shadcn `CodeBlock` with `@streamdown/code` highlighting directly,
// so Streamdown only needs the CJK plugin here.
const PLUGINS: PluginConfig = { cjk };

const SHIKI_THEMES: HighlightOptions["themes"] = ["github-light", "github-dark"];

// Streamdown's own list without `raw`: HTML in the model's output is not parsed and shows as text. The
// plugin for links goes first, before sanitizing replaces what it does not allow.
const REHYPE_PLUGINS: NonNullable<StreamdownProps["rehypePlugins"]> = [
  plainLinks,
  ...Object.entries(defaultRehypePlugins)
    .filter(([name]) => name !== "raw")
    .map(([, plugin]) => plugin),
];

// Links are opened by the caller's own handler; Streamdown's confirmation dialog is not used.
const LINK_SAFETY: LinkSafetyConfig = { enabled: false };

// Code blocks use shadcn `CodeBlock` controls directly; tables have no built-in controls.
const CONTROLS: ControlsConfig = { code: false, table: false };

const LINK =
  "rounded-sm text-link underline underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

// Shared prose base; font-size & heading scales are separated between default (`text-prose`) and `quiet` (`text-sm`)
// so `cn()` never emits conflicting custom `@theme` tokens alongside standard Tailwind text sizes.
const PROSE_BASE = cn(
  "min-w-0 select-text",
  "[&_:is(h1,h2,h3,h4,h5,h6)]:font-bold",
  // The caret Streamdown puts after the text that is arriving blinks once a second.
  "[&>*:last-child]:after:animate-[caret-blink_1s_ease-out_infinite] [&>*:last-child]:after:motion-reduce:animate-none",
);

const PROSE_DEFAULT =
  "text-prose [&_h1]:text-xl [&_h2]:text-lg [&_h3]:text-base [&_h4]:text-prose [&_h5]:text-prose [&_h6]:text-prose";
const PROSE_QUIET =
  "text-sm text-muted-foreground [&_h1]:text-base [&_h1]:text-foreground [&_h2]:text-prose [&_h2]:text-foreground [&_h3]:text-sm [&_h3]:text-foreground [&_h4]:text-sm [&_h5]:text-sm [&_h6]:text-sm";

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
  | "i18n.markdown.copyLink"
  | "i18n.markdown.copyCode"
  | "i18n.markdown.copied"
  | "i18n.markdown.copyCodeStreaming"
  | "i18n.markdown.wrapCode"
  | "i18n.markdown.unwrapCode"
  | "i18n.markdown.imagePending"
  | "i18n.markdown.image";

export interface MarkdownLabels {
  readonly openLink: string;
  readonly copyLink: string;
  readonly copyCode: string;
  readonly copied: string;
  readonly copyCodeStreaming: string;
  readonly wrapCode: string;
  readonly unwrapCode: string;
  readonly imagePending: string;
  readonly image: (label: string) => string;
}

/** Builds `MarkdownLabels` from any translator covering the shared `i18n.markdown.*` keys. */
export function markdownLabels(
  t: (key: MarkdownLabelKey, params?: { readonly label: string }) => string,
): MarkdownLabels {
  return {
    openLink: t("i18n.markdown.openLink"),
    copyLink: t("i18n.markdown.copyLink"),
    copyCode: t("i18n.markdown.copyCode"),
    copied: t("i18n.markdown.copied"),
    copyCodeStreaming: t("i18n.markdown.copyCodeStreaming"),
    wrapCode: t("i18n.markdown.wrapCode"),
    unwrapCode: t("i18n.markdown.unwrapCode"),
    imagePending: t("i18n.markdown.imagePending"),
    image: (label) => t("i18n.markdown.image", { label }),
  };
}

interface MarkdownContextValue {
  readonly labels: MarkdownLabels;
  readonly quiet: boolean;
  readonly onOpenExternal: ((url: string) => void) | undefined;
  readonly onCopy: (text: string) => Promise<boolean>;
}

const MarkdownContext = createContext<MarkdownContextValue | null>(null);

function useMarkdownContext(): MarkdownContextValue {
  const value = useContext(MarkdownContext);
  if (value === null) throw new Error("MarkdownContext is missing");
  return value;
}

interface WebLinkProps {
  readonly href: string;
  readonly children: ReactNode;
  readonly labels: MarkdownLabels;
  readonly onOpenExternal: ((url: string) => void) | undefined;
  readonly onCopy: (text: string) => Promise<boolean>;
}

/** A link to a web address: opens via `onOpenExternal` when wired, otherwise stays non-clickable text with copy menu. */
function WebLink({ href, children, labels, onOpenExternal, onCopy }: WebLinkProps) {
  return (
    <ContextMenu>
      {/* The link's menu is its own: the menu of the turn around it stays closed. */}
      <ContextMenuTrigger render={<span />} className="select-text" onContextMenu={(event) => event.stopPropagation()}>
        <Tooltip>
          {onOpenExternal !== undefined ? (
            <TooltipTrigger
              render={
                // The address is real; the click hands it to the system browser instead of navigating this window.
                <a
                  href={href}
                  className={LINK}
                  onClick={(event) => {
                    event.preventDefault();
                    onOpenExternal(href);
                  }}
                />
              }
            >
              {children}
            </TooltipTrigger>
          ) : (
            <TooltipTrigger
              render={
                <span
                  // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard-focusable tooltip trigger for read-only URL preview.
                  tabIndex={0}
                  className="cursor-default rounded-sm underline decoration-dotted underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                />
              }
            >
              {children}
            </TooltipTrigger>
          )}
          <TooltipContent className="break-all">{href}</TooltipContent>
        </Tooltip>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-auto min-w-44">
        {onOpenExternal !== undefined ? (
          <ContextMenuItem onClick={() => onOpenExternal(href)}>{labels.openLink}</ContextMenuItem>
        ) : null}
        <ContextMenuItem onClick={() => void onCopy(href)}>{labels.copyLink}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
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
  if (isBlock === undefined) {
    return (
      <code
        data-streamdown="inline-code"
        className={cn("rounded-sm bg-muted px-1.5 py-0.5 font-mono text-code", className)}
        {...rest}
      >
        {children}
      </code>
    );
  }
  const metastring = typeof node?.properties?.metastring === "string" ? node.properties.metastring : undefined;
  const codeText = trimTrailingNewlines(extractCodeText(children));
  return <MarkdownCodeBlock codeText={codeText} className={className} metastring={metastring} />;
}

function MarkdownLink({ href, children }: ComponentProps<"a"> & ExtraProps) {
  const { labels, onOpenExternal, onCopy } = useMarkdownContext();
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
              className="cursor-default rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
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
    <WebLink href={href} labels={labels} onOpenExternal={onOpenExternal} onCopy={onCopy}>
      {children}
    </WebLink>
  );
}

function MarkdownImage({ src, alt }: ComponentProps<"img"> & ExtraProps) {
  const { labels, onOpenExternal, onCopy } = useMarkdownContext();
  // Never an `<img>`: loading an address from the model's output would send a request to any server.
  if (typeof src !== "string" || src === INCOMPLETE_IMAGE) {
    return <span>{labels.imagePending}</span>;
  }
  const label = labels.image(alt === undefined || alt === "" ? src : alt);
  if (!isWebUrl(src)) return <span>{label}</span>;
  return (
    <WebLink href={src} labels={labels} onOpenExternal={onOpenExternal} onCopy={onCopy}>
      {label}
    </WebLink>
  );
}

function MarkdownTable({ className, node: _node, ...props }: ComponentProps<"table"> & ExtraProps) {
  return (
    <div className="my-3 overflow-hidden rounded-lg border border-border">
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
  return <TableHead className={cn("h-9 px-3 whitespace-normal", className)} {...props} />;
}

function MarkdownTd({ className, node: _node, ...props }: ComponentProps<"td"> & ExtraProps) {
  return <TableCell className={cn("px-3 py-2 whitespace-normal", className)} {...props} />;
}

const COMPONENTS: Components = {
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
  /** Opens a web address in the system browser. */
  readonly onOpenExternal?: (url: string) => void;
  readonly onCopy?: (text: string) => Promise<boolean>;
}

/** Renders nothing the model's output could use to load anything: no HTML elements, no images. */
export const Markdown = memo(function Markdown({
  text,
  streaming,
  quiet = false,
  className,
  labels,
  onOpenExternal,
  onCopy = defaultCopy,
}: MarkdownProps) {
  const ctxValue = useMemo<MarkdownContextValue>(
    () => ({ labels, quiet, onOpenExternal, onCopy }),
    [labels, quiet, onOpenExternal, onCopy],
  );
  return (
    <MarkdownContext.Provider value={ctxValue}>
      <Streamdown
        className={cn(PROSE_BASE, quiet ? PROSE_QUIET : PROSE_DEFAULT, className)}
        components={COMPONENTS}
        plugins={PLUGINS}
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
