// Removable staged quote chips (diff comments, editor code selections, diagnostics) shown above the composer textarea.

import type { Translate } from "@sokami/desktop-i18n";
import { Button } from "@sokami/ui-desktop/components/button";
import { CodeBlock, CodeBlockContent } from "@sokami/ui-desktop/components/code-block";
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
  if (kind === "diff-comment") return <MessageSquareQuote className="size-3.5 shrink-0 text-muted-foreground" />;
  if (kind === "diagnostic") return <AlertTriangle className="size-3.5 shrink-0 text-warning" />;
  return <Code2 className="size-3.5 shrink-0 text-muted-foreground" />;
}

export function QuotesBar({ quotes, t, onRemove, onClearAll }: QuotesBarProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  if (quotes.length === 0) return null;

  const expanded = expandedId === null ? undefined : quotes.find((item) => item.id === expandedId);

  return (
    <div data-slot="composer-quotes-bar" className="flex flex-col gap-2 px-3 pt-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {quotes.map((quote) => {
          const isExpanded = expanded?.id === quote.id;
          return (
            <div
              key={quote.id}
              data-slot="composer-quote-chip"
              data-quote-kind={quote.kind}
              className={cn(
                "group inline-flex max-w-68 items-center gap-1 rounded-lg border border-border/80 bg-muted/60 py-1 pr-1 pl-2 text-xs text-foreground transition-colors",
                isExpanded && "border-foreground/25 bg-accent/70",
              )}
            >
              <button
                type="button"
                aria-expanded={isExpanded}
                className="flex min-w-0 items-center gap-1.5 text-left outline-none focus-visible:underline"
                onClick={() => setExpandedId(isExpanded ? null : quote.id)}
              >
                <QuoteIcon kind={quote.kind} />
                <span className="truncate font-mono text-[11.5px] font-medium">{quote.label}</span>
                {quote.detail !== undefined && quote.detail !== "" ? (
                  <span className="max-w-28 truncate text-[11px] text-muted-foreground">{quote.detail}</span>
                ) : null}
              </button>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("composer.quotes.remove")}
                      className="size-5 shrink-0 rounded-md text-muted-foreground hover:text-foreground"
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
            </div>
          );
        })}

        {quotes.length > 1 ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
            onClick={() => {
              setExpandedId(null);
              onClearAll();
            }}
          >
            {t("composer.quotes.clearAll")}
          </Button>
        ) : null}
      </div>

      {expanded !== undefined ? (
        <CodeBlock size="sm">
          <CodeBlockContent wrap className="max-h-36 text-xs">
            {expanded.markdown.slice(0, 8000)}
          </CodeBlockContent>
        </CodeBlock>
      ) : null}
    </div>
  );
}
