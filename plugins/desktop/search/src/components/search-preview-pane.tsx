// Right-hand context preview pane shown on wide viewports when full-text search has an active hit.

import type { Translate } from "@sokami/desktop-i18n";
import { Badge } from "@sokami/ui-desktop/components/badge";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@sokami/ui-desktop/components/breadcrumb";
import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  Archive,
  ArrowLeft,
  Bot,
  Check,
  Columns2,
  Copy,
  CornerDownLeft,
  Folder,
  GitBranch,
  Heading,
  MessageSquare,
  Sparkles,
  User,
  Wrench,
} from "lucide-react";
import { useEffect, useState } from "react";
import { type EnrichedSearchHit, parseHighlightedSegments, stripHighlightSentinels } from "../search-helpers.ts";

function formatPreviewTime(timestamp: number): string {
  const locale =
    typeof document !== "undefined" && document.documentElement.lang !== "" ? document.documentElement.lang : undefined;
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(timestamp));
}

export interface SearchPreviewPaneProps {
  readonly hit: EnrichedSearchHit;
  readonly t: Translate;
  /** Shows the preview full-width on narrow viewports (`<768px`). */
  readonly mobileOpen?: boolean;
  onBack?(): void;
  onOpen(hit: EnrichedSearchHit): void;
  onOpenInSplit(hit: EnrichedSearchHit): void;
  onCopyExcerpt(text: string): Promise<boolean>;
}

/** Renders the multi-line highlighted excerpt and direct jump/split/copy actions for the selected hit. */
export function SearchPreviewPane({
  hit,
  t,
  mobileOpen = false,
  onBack,
  onOpen,
  onOpenInSplit,
  onCopyExcerpt,
}: SearchPreviewPaneProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const hitKey = `${hit.sessionId}:${hit.seq}:${hit.kind}`;
  const copied = copiedKey === hitKey;

  useEffect(() => {
    if (copiedKey === null) return;
    const timer = setTimeout(() => setCopiedKey(null), 1500);
    return () => clearTimeout(timer);
  }, [copiedKey]);

  const segments = parseHighlightedSegments(hit.preview || hit.snippet);
  const formattedTime = formatPreviewTime(hit.createdAt);

  const kindMeta = (() => {
    switch (hit.kind) {
      case "title":
        return { icon: Heading, label: t("search.dialog.kindTitle") };
      case "user":
        return { icon: User, label: t("search.dialog.kindUser") };
      case "assistant":
        return { icon: Sparkles, label: t("search.dialog.kindAssistant") };
      case "tool_output":
        return {
          icon: Wrench,
          label:
            hit.toolName !== undefined
              ? `${t("search.dialog.kindTool")}: ${hit.toolName}`
              : t("search.dialog.kindTool"),
        };
    }
  })();
  const KindIcon = kindMeta.icon;

  const handleCopy = async (): Promise<void> => {
    const ok = await onCopyExcerpt(stripHighlightSentinels(hit.preview || hit.snippet));
    if (!ok) return;
    setCopiedKey(hitKey);
  };

  return (
    <aside
      aria-label={t("search.preview.label")}
      className={cn(
        "min-h-0 flex-col bg-muted/20 md:flex md:w-[44%] md:shrink-0 md:border-l md:border-border/80",
        mobileOpen ? "flex min-w-0 flex-1" : "hidden",
      )}
    >
      <div className="flex shrink-0 flex-col gap-2 border-b border-border px-4 py-3">
        {mobileOpen && onBack !== undefined ? (
          <div className="md:hidden">
            <Button type="button" variant="ghost" size="xs" className="-ml-2 gap-1 text-xs" onClick={onBack}>
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              <span>{t("search.preview.backToList")}</span>
            </Button>
          </div>
        ) : null}

        {/* Path-style ownership breadcrumb: Project / Session */}
        <Breadcrumb aria-label={t("search.preview.label")} className="min-w-0">
          <BreadcrumbList className="flex-nowrap gap-1 text-xs">
            <BreadcrumbItem className="min-w-0 shrink-0">
              <Folder className="size-3 shrink-0" aria-hidden="true" />
              <span className="max-w-[120px] truncate">{hit.projectLabel ?? t("search.dialog.projectNone")}</span>
              {hit.projectRemoved ? (
                <Badge variant="outline" className="shrink-0 px-1.5 text-xs font-normal">
                  {t("search.dialog.removedProject")}
                </Badge>
              ) : null}
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem className="min-w-0 flex-1">
              <MessageSquare className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <BreadcrumbPage className="min-w-0 flex-1 truncate font-normal">
                {hit.groupSessionTitle || t("search.dialog.untitled")}
              </BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>

        {/* Hit kind, optional subagent/worktree/archive metadata, and exact timestamp */}
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <Badge variant="secondary" className="gap-1 font-normal">
            <KindIcon className="size-3" aria-hidden="true" />
            <span>{kindMeta.label}</span>
          </Badge>
          {hit.isSubagent ? (
            <Badge variant="outline" className="gap-1 font-normal text-muted-foreground">
              <Bot className="size-3" aria-hidden="true" />
              <span>
                {hit.agentRole !== undefined
                  ? t("search.dialog.subagentRole", { role: hit.agentRole })
                  : t("search.dialog.subagentBadge")}
              </span>
            </Badge>
          ) : null}
          {hit.worktreeBranch !== undefined ? (
            <Badge variant="outline" className="max-w-[160px] gap-1 font-mono font-normal text-muted-foreground">
              <GitBranch className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{hit.worktreeBranch}</span>
            </Badge>
          ) : null}
          {hit.matchMode === "session" ? (
            <Badge variant="outline" className="font-normal text-muted-foreground">
              {t("search.dialog.sessionMatch")}
            </Badge>
          ) : null}
          {hit.archived ? (
            <Badge variant="outline" className="gap-1 font-normal text-muted-foreground">
              <Archive className="size-3" aria-hidden="true" />
              <span>{t("search.dialog.archivedBadge")}</span>
            </Badge>
          ) : null}
          <span className="ml-auto text-xs tabular-nums">{formattedTime}</span>
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="px-4 py-3">
          <div
            className={cn(
              "break-words whitespace-pre-wrap text-foreground",
              hit.kind === "tool_output" ? "font-mono text-code leading-relaxed" : "text-ui-sm leading-relaxed",
            )}
          >
            {segments.map((seg) =>
              seg.highlighted ? (
                <mark
                  key={`pm-${seg.offset}`}
                  className="rounded-[3px] bg-warning/25 px-0.5 text-warning ring-1 ring-warning/30"
                >
                  {seg.text}
                </mark>
              ) : (
                <span key={`pt-${seg.offset}`}>{seg.text}</span>
              ),
            )}
          </div>
        </div>
      </ScrollArea>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-border/80 bg-popover/60 px-3 py-2">
        <Button type="button" size="sm" variant="default" className="gap-1.5 text-xs" onClick={() => onOpen(hit)}>
          <CornerDownLeft className="size-3.5" />
          <span>{hit.turnId !== null ? t("search.preview.jumpToTurn") : t("search.preview.openSession")}</span>
          <Kbd className="ml-0.5 bg-primary-foreground/15 text-primary-foreground">Enter</Kbd>
        </Button>

        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="gap-1.5 text-xs"
          onClick={() => onOpenInSplit(hit)}
        >
          <Columns2 className="size-3.5" />
          <span>{t("search.preview.openSplit")}</span>
        </Button>

        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="ml-auto gap-1 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => void handleCopy()}
        >
          {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
          <span>{copied ? t("search.preview.copied") : t("search.preview.copy")}</span>
        </Button>
      </div>
    </aside>
  );
}
