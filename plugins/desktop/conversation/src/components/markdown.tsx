// Markdown of an assistant message, rendered by Streamdown under the conversation's rules for links, images and HTML.

import type { Translate } from "@sokami/desktop-i18n";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@sokami/ui-desktop/components/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { memo, type ReactNode, useMemo } from "react";
import {
  type Components,
  type ControlsConfig,
  defaultRehypePlugins,
  type LinkSafetyConfig,
  type PluginConfig,
  Streamdown,
  type StreamdownProps,
} from "streamdown";
import { isInPageLink, isWebUrl, plainLinks } from "../plain-links.ts";

/** The `src` Streamdown hands to the image component while an image's Markdown is still arriving. */
const INCOMPLETE_IMAGE = "streamdown:incomplete-image";

// @streamdown/code declares `isIncomplete?: boolean | undefined`, streamdown `isIncomplete?: boolean`: under
// exactOptionalPropertyTypes the two plugin types are not assignable to each other, hence the assertion.
const PLUGINS: PluginConfig = { cjk, code: code as NonNullable<PluginConfig["code"]> };

// Streamdown's own list without `raw`: HTML in the model's output is not parsed and shows as text. The
// plugin for links goes first, before sanitizing replaces what it does not allow.
const REHYPE_PLUGINS: NonNullable<StreamdownProps["rehypePlugins"]> = [
  plainLinks,
  ...Object.entries(defaultRehypePlugins)
    .filter(([name]) => name !== "raw")
    .map(([, plugin]) => plugin),
];

// Links are opened by this plugin's own component; Streamdown's confirmation dialog is not used.
const LINK_SAFETY: LinkSafetyConfig = { enabled: false };

// A code block only copies. Tables have no controls: their menus are not part of this interface.
const CONTROLS: ControlsConfig = { code: { copy: true, download: false }, table: false };

const LINK = "text-link underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring";

// Headings one step smaller than a document's and all bold; inline code and code blocks in this theme's colours.
const PROSE = cn(
  "min-w-0 text-prose select-text",
  "[&_h1]:text-xl [&_h2]:text-lg [&_h3]:text-base [&_h4]:text-prose [&_h5]:text-prose [&_h6]:text-prose",
  "[&_:is(h1,h2,h3,h4,h5,h6)]:font-bold",
  "[&_[data-streamdown=inline-code]]:rounded-sm [&_[data-streamdown=inline-code]]:bg-muted [&_[data-streamdown=inline-code]]:text-code",
  "[&_[data-streamdown=code-block]]:bg-card [&_[data-streamdown=code-block-body]]:text-code",
  // The caret Streamdown puts after the text that is arriving blinks once a second.
  "[&>*:last-child]:after:animate-[caret-blink_1s_ease-out_infinite] [&>*:last-child]:after:motion-reduce:animate-none",
);

interface WebLinkProps {
  href: string;
  children: ReactNode;
  t: Translate;
  onOpenExternal(url: string): void;
  onCopy(text: string): Promise<boolean>;
}

/** A link to a web address: a click and "open in browser" hand it to the system browser. */
function WebLink({ href, children, t, onOpenExternal, onCopy }: WebLinkProps) {
  return (
    <ContextMenu>
      {/* The link's menu is its own: the menu of the turn around it stays closed. */}
      <ContextMenuTrigger render={<span />} className="select-text" onContextMenu={(event) => event.stopPropagation()}>
        <Tooltip>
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
          <TooltipContent className="break-all">{href}</TooltipContent>
        </Tooltip>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-auto min-w-44">
        <ContextMenuItem onClick={() => onOpenExternal(href)}>{t("conversation.markdown.openLink")}</ContextMenuItem>
        <ContextMenuItem onClick={() => void onCopy(href)}>{t("conversation.markdown.copyLink")}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

export interface MarkdownProps {
  text: string;
  /** The text is still arriving: unfinished Markdown is closed for display. */
  streaming: boolean;
  /** The smaller, quieter text of a thinking block; it has no caret. */
  quiet?: boolean;
  t: Translate;
  /** Opens a web address in the system browser. */
  onOpenExternal(url: string): void;
  onCopy(text: string): Promise<boolean>;
}

/** Renders nothing the model's output could use to load anything: no HTML elements, no images. */
export const Markdown = memo(function Markdown({
  text,
  streaming,
  quiet = false,
  t,
  onOpenExternal,
  onCopy,
}: MarkdownProps) {
  const components = useMemo<Components>(
    () => ({
      a: ({ href, children }) => {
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
        if (!isWebUrl(href)) return <span title={href}>{children}</span>;
        return (
          <WebLink href={href} t={t} onOpenExternal={onOpenExternal} onCopy={onCopy}>
            {children}
          </WebLink>
        );
      },
      // Never an `<img>`: loading an address from the model's output would send a request to any server.
      img: ({ src, alt }) => {
        if (typeof src !== "string" || src === INCOMPLETE_IMAGE) {
          return <span>{t("conversation.markdown.imagePending")}</span>;
        }
        const label = t("conversation.markdown.image", { label: alt === undefined || alt === "" ? src : alt });
        if (!isWebUrl(src)) return <span>{label}</span>;
        return (
          <WebLink href={src} t={t} onOpenExternal={onOpenExternal} onCopy={onCopy}>
            {label}
          </WebLink>
        );
      },
    }),
    [t, onOpenExternal, onCopy],
  );
  const translations = useMemo(
    () => ({ copyCode: t("conversation.markdown.copyCode"), copied: t("conversation.markdown.copied") }),
    [t],
  );
  return (
    <Streamdown
      className={cn(PROSE, quiet && "text-sm text-muted-foreground")}
      components={components}
      plugins={PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      linkSafety={LINK_SAFETY}
      controls={CONTROLS}
      translations={translations}
      // Neither code blocks nor tables are limited in height: the conversation is what scrolls.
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
  );
});
