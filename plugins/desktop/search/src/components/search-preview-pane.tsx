// Right-hand context preview pane shown on wide viewports when full-text search has an active hit.

import type { Translate } from "@sokami/desktop-i18n";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  Archive,
  Bot,
  Check,
  ChevronRight,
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
import { useState } from "react";
import { type EnrichedSearchHit, parseHighlightedSegments, stripHighlightSentinels } from "../search-helpers.ts";

const PREVIEW_TIME_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export interface SearchPreviewPaneProps {
  readonly hit: EnrichedSearchHit;
  readonly t: Translate;
  onOpen(hit: EnrichedSearchHit): void;
  onOpenInSplit(hit: EnrichedSearchHit): void;
  onCopyExcerpt(text: string): Promise<boolean>;
}

/** Renders the multi-line highlighted excerpt and direct jump/split/copy actions for the selected hit. */
export function SearchPreviewPane({ hit, t, onOpen, onOpenInSplit, onCopyExcerpt }: SearchPreviewPaneProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const hitKey = `${hit.sessionId}:${hit.seq}:${hit.kind}`;
  const copied = copiedKey === hitKey;

  const segments = parseHighlightedSegments(hit.preview || hit.snippet);
  const formattedTime = PREVIEW_TIME_FORMAT.format(new Date(hit.createdAt));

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
    setTimeout(() => {
      setCopiedKey((current) => (current === hitKey ? null : current));
    }, 1500);
  };

  return (
    <aside
      aria-label={t("search.preview.label")}
      className="hidden w-[44%] shrink-0 flex-col border-l border-border bg-muted/15 md:flex"
    >
      <div className="flex flex-col gap-2 border-b border-border px-4 py-3">
        {/* Path-style ownership breadcrumb: Project / Session */}
        <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <Folder className="size-3 shrink-0 opacity-75" aria-hidden="true" />
          <span className="max-w-[120px] shrink-0 truncate">{hit.projectLabel ?? t("search.dialog.projectNone")}</span>
          {hit.projectRemoved ? (
            <Badge variant="outline" className="h-4 shrink-0 px-1 text-[10px] font-normal">
              {t("search.dialog.removedProject")}
            </Badge>
          ) : null}
          <ChevronRight className="size-3 shrink-0 opacity-50" aria-hidden="true" />
          <MessageSquare className="size-3 shrink-0 text-foreground/75" aria-hidden="true" />
          <h3 className="min-w-0 flex-1 truncate font-semibold text-foreground">
            {hit.groupSessionTitle || t("search.dialog.untitled")}
          </h3>
        </div>

        {/* Hit kind, optional subagent/worktree/archive metadata, and exact timestamp */}
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <Badge variant="secondary" className="h-5 gap-1 px-1.5 text-[11px] font-normal">
            <KindIcon className="size-3" aria-hidden="true" />
            <span>{kindMeta.label}</span>
          </Badge>
          {hit.isSubagent ? (
            <Badge variant="outline" className="h-5 gap-1 px-1.5 text-[11px] font-normal text-muted-foreground">
              <Bot className="size-3" aria-hidden="true" />
              <span>
                {hit.agentRole !== undefined
                  ? t("search.dialog.subagentRole", { role: hit.agentRole })
                  : t("search.dialog.subagentBadge")}
              </span>
            </Badge>
          ) : null}
          {hit.worktreeBranch !== undefined ? (
            <span className="inline-flex max-w-[140px] items-center gap-1 truncate font-mono text-[11px]">
              <GitBranch className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{hit.worktreeBranch}</span>
            </span>
          ) : null}
          {hit.matchMode === "session" ? (
            <Badge variant="outline" className="h-5 px-1.5 text-[11px] font-normal text-muted-foreground">
              {t("search.dialog.sessionMatch")}
            </Badge>
          ) : null}
          {hit.archived ? (
            <Badge variant="outline" className="h-5 gap-1 px-1.5 text-[11px] font-normal text-muted-foreground">
              <Archive className="size-3" aria-hidden="true" />
              <span>{t("search.dialog.archivedBadge")}</span>
            </Badge>
          ) : null}
          <span className="ml-auto text-[11px] tabular-nums">{formattedTime}</span>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <div
          className={cn(
            "break-words whitespace-pre-wrap text-foreground/90",
            hit.kind === "tool_output" ? "font-mono text-code leading-relaxed" : "text-xs leading-relaxed",
          )}
        >
          {segments.map((seg) =>
            seg.highlighted ? (
              <mark key={`pm-${seg.offset}`} className="rounded-[2px] bg-warning/15 px-0.5 font-medium text-warning">
                {seg.text}
              </mark>
            ) : (
              <span key={`pt-${seg.offset}`}>{seg.text}</span>
            ),
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-border bg-background/60 px-3 py-2">
        <Button type="button" size="sm" variant="default" className="gap-1.5 text-xs" onClick={() => onOpen(hit)}>
          <CornerDownLeft className="size-3.5" />
          <span>{hit.turnId !== null ? t("search.preview.jumpToTurn") : t("search.preview.openSession")}</span>
          <Kbd className="ml-0.5 bg-primary-foreground/15 text-primary-foreground">Enter</Kbd>
        </Button>

        <Button
          type="button"
          size="sm"
          variant="outline"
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
