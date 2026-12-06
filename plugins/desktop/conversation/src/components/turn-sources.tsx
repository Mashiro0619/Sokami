// Official shadcn AI Elements `Sources` collapsible Trace + `HoverCard` preview, plus TurnCitations context.

import type { Translate } from "@sokami/desktop-i18n";
import { Button } from "@sokami/ui-desktop/components/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@sokami/ui-desktop/components/hover-card";
import { toast } from "@sokami/ui-desktop/components/sonner";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@sokami/ui-desktop/components/trace";
import type { MarkdownCitation } from "@sokami/ui-desktop/composed/markdown";
import { formatSafeDisplayUrl, isSafeExternalWebUrl } from "@sokami/ui-desktop/lib/plain-links";
import { ExternalLink, Globe } from "lucide-react";
import { createContext, useContext } from "react";
import type { TurnSource } from "../sources.ts";

const EMPTY_CITATIONS: ReadonlyMap<string, MarkdownCitation> = new Map();

export const TurnCitationsContext = createContext<ReadonlyMap<string, MarkdownCitation>>(EMPTY_CITATIONS);

export function useTurnCitations(): ReadonlyMap<string, MarkdownCitation> {
  return useContext(TurnCitationsContext);
}

export interface TurnSourcesProps {
  readonly sources: readonly TurnSource[];
  readonly t: Translate;
  readonly onOpenExternal?: ((url: string) => void) | undefined;
  readonly onCopy: (text: string) => Promise<boolean>;
}

/** Collapsible sources tray summarizing every web URL fetched during the turn. */
export function TurnSources({ sources, t, onOpenExternal, onCopy }: TurnSourcesProps) {
  if (sources.length === 0) return null;
  const distinctHosts = [...new Set(sources.map((source) => source.host))];

  return (
    <div data-slot="turn-sources" className="pt-0.5">
      <Trace>
        <TraceCollapsible>
          <TraceCollapsibleTrigger>
            <TraceLine>
              <TraceIcon>
                <Globe className="size-3.5" />
              </TraceIcon>
              <TraceTitle>{t("conversation.sources.title", { count: sources.length })}</TraceTitle>
              <TraceDescription className="min-w-0 shrink truncate">
                {distinctHosts.slice(0, 3).join(" · ")}
                {distinctHosts.length > 3 ? ` +${distinctHosts.length - 3}` : ""}
              </TraceDescription>
            </TraceLine>
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent>
            <div className="flex flex-wrap gap-1.5 pt-1">
              {sources.map((source) => {
                const displayUrl = source.displayUrl ?? formatSafeDisplayUrl(source.url);
                const canOpen = onOpenExternal !== undefined && isSafeExternalWebUrl(source.url);
                return (
                  <HoverCard key={source.url}>
                    <HoverCardTrigger
                      render={
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="max-w-full gap-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                          onClick={() => {
                            if (canOpen) {
                              onOpenExternal(source.url);
                            } else {
                              void onCopy(displayUrl).then((ok) => {
                                if (ok) toast(t("conversation.status.copied"));
                              });
                            }
                          }}
                        />
                      }
                    >
                      <Globe className="size-3 shrink-0" aria-hidden="true" />
                      <span className="max-w-44 truncate text-foreground">{source.title ?? source.host}</span>
                      {source.title !== undefined ? (
                        <span className="hidden max-w-28 truncate text-muted-foreground sm:inline">{source.host}</span>
                      ) : null}
                      <ExternalLink className="size-3 shrink-0 opacity-60" aria-hidden="true" />
                    </HoverCardTrigger>
                    <HoverCardContent side="top" align="start" className="w-80 space-y-1.5 text-xs">
                      <div className="flex items-center gap-1.5 text-muted-foreground">
                        <Globe className="size-3.5 shrink-0" aria-hidden="true" />
                        <span className="truncate font-mono">{source.host}</span>
                      </div>
                      {source.title !== undefined ? (
                        <p className="text-sm leading-snug font-medium text-foreground">{source.title}</p>
                      ) : null}
                      {source.snippet !== undefined ? (
                        <p className="line-clamp-3 leading-relaxed text-muted-foreground">{source.snippet}</p>
                      ) : null}
                      <p className="truncate font-mono text-muted-foreground">{displayUrl}</p>
                    </HoverCardContent>
                  </HoverCard>
                );
              })}
            </div>
          </TraceCollapsibleContent>
        </TraceCollapsible>
      </Trace>
    </div>
  );
}
