// Removable staged quote chips (diff comments, editor code selections, diagnostics) shown above the composer textarea.

import type { Translate } from "@sokami/desktop-i18n";
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "@sokami/ui-desktop/components/attachment";
import { Button } from "@sokami/ui-desktop/components/button";
import { CodeBlock, CodeBlockContent, CodeBlockFooter } from "@sokami/ui-desktop/components/code-block";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { AlertTriangle, Code2, MessageSquareQuote, X } from "lucide-react";
import { useState } from "react";
import type { ComposerQuote } from "../types.ts";

export interface QuotesBarProps {
  readonly quotes: readonly ComposerQuote[];
  readonly t: Translate;
  onRemove(quoteId: string): void;
  onClearAll(): void;
}

function QuoteIcon({ kind }: { kind: ComposerQuote["kind"] }) {
  if (kind === "diff-comment") return <MessageSquareQuote className="text-muted-foreground" />;
  if (kind === "diagnostic") return <AlertTriangle className="text-warning" />;
  return <Code2 className="text-muted-foreground" />;
}

export function QuotesBar({ quotes, t, onRemove, onClearAll }: QuotesBarProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  if (quotes.length === 0) return null;

  const expanded = expandedId === null ? undefined : quotes.find((item) => item.id === expandedId);

  return (
    <div data-slot="composer-quotes-bar" className="flex flex-col gap-2 px-3 pt-2.5">
      <ScrollArea className="max-h-28">
        <div className="flex flex-wrap items-center gap-1.5">
          {quotes.map((quote) => {
            const isExpanded = expanded?.id === quote.id;
            return (
              <Attachment
                key={quote.id}
                size="xs"
                data-quote-kind={quote.kind}
                className={cn(
                  "max-w-68 min-w-0 flex-nowrap bg-muted/60",
                  isExpanded && "border-foreground/25 bg-accent/70",
                )}
              >
                <AttachmentTrigger
                  aria-expanded={isExpanded}
                  aria-label={quote.label}
                  onClick={() => setExpandedId(isExpanded ? null : quote.id)}
                />
                <AttachmentMedia className="size-6 bg-transparent">
                  <QuoteIcon kind={quote.kind} />
                </AttachmentMedia>
                <AttachmentContent className="px-0 py-0.5">
                  <AttachmentTitle className="font-mono text-xs">{quote.label}</AttachmentTitle>
                  {quote.detail !== undefined && quote.detail !== "" ? (
                    <AttachmentDescription className="max-w-36">{quote.detail}</AttachmentDescription>
                  ) : null}
                </AttachmentContent>
                <AttachmentActions>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <AttachmentAction
                          aria-label={t("composer.quotes.remove")}
                          className="size-6 rounded-md text-muted-foreground hover:text-foreground"
                          onClick={() => {
                            if (isExpanded) setExpandedId(null);
                            onRemove(quote.id);
                          }}
                        />
                      }
                    >
                      <X className="size-3" />
                    </TooltipTrigger>
                    <TooltipContent>{t("composer.quotes.remove")}</TooltipContent>
                  </Tooltip>
                </AttachmentActions>
              </Attachment>
            );
          })}

          {quotes.length > 1 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => {
                setExpandedId(null);
                onClearAll();
              }}
            >
              {t("composer.quotes.clearAll")}
            </Button>
          ) : null}
        </div>
      </ScrollArea>

      {expanded !== undefined ? (
        <CodeBlock size="sm">
          <CodeBlockContent wrap className="max-h-36 text-xs">
            {expanded.markdown.slice(0, 8000)}
          </CodeBlockContent>
          {expanded.markdown.length > 8000 ? (
            <CodeBlockFooter className="text-xs">
              {t("composer.quotes.truncated", { shown: 8000, total: expanded.markdown.length })}
            </CodeBlockFooter>
          ) : null}
        </CodeBlock>
      ) : null}
    </div>
  );
}
