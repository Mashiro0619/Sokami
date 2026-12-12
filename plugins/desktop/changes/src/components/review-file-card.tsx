// Collapsible PR-style file diff card with sticky header, lazy viewport loading, inline comments, and undo/redo.

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { ChangedFile, FileDiff, TurnChanges, UnstoredReason } from "@sokami/host-changes/protocol";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@sokami/ui-desktop/components/empty";
import { Skeleton } from "@sokami/ui-desktop/components/skeleton";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import {
  type DiffLineSelection,
  type DiffLineTarget,
  DiffView,
  type DiffViewMode,
} from "@sokami/ui-desktop/composed/diff-view";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileMinus,
  FilePen,
  FilePlus,
  MessageSquareQuote,
  Redo2,
  Trash2,
  Undo2,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef } from "react";
import { type ReviewFileEntry, splitFilePath } from "../review-helpers.ts";
import { formatLineRangeLabel, type InlineReviewComment } from "../store.ts";

export type DiffLoadState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly diff: FileDiff }
  | { readonly status: "error"; readonly message: string };

export function FileStatusBadge({ status }: { readonly status: ChangedFile["status"] }) {
  if (status === "added") return <FilePlus className="size-3.5 shrink-0 text-success" aria-hidden="true" />;
  if (status === "deleted") return <FileMinus className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />;
  return <FilePen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

function unstoredText(t: Translate, reason: UnstoredReason): string {
  if (reason === "oversized") return t("changes.review.unavailableOversized");
  if (reason === "budget") return t("changes.review.unavailableBudget");
  return t("changes.review.unavailableIncomplete");
}

export interface ReviewFileCardProps {
  readonly entry: ReviewFileEntry;
  readonly diffState: DiffLoadState;
  readonly viewMode: DiffViewMode;
  readonly wrap: boolean;
  readonly collapsed: boolean;
  readonly actionDisabled: boolean;
  readonly busyMode: "undo" | "redo" | null;
  readonly disabledReason: string | null;
  readonly scrollRoot: HTMLDivElement | null;
  readonly fileComments: readonly InlineReviewComment[];
  readonly selectedRange: DiffLineSelection | null;
  readonly draftComment: DiffLineSelection | null;
  readonly commentText: string;
  readonly t: Translate;
  readonly registerRef: (key: string, node: HTMLElement | null) => void;
  readonly onToggleCollapse: (key: string) => void;
  readonly onRequestLoad: (key: string) => void;
  readonly onRetry: (key: string) => void;
  readonly onUndoFile: (turn: TurnChanges, path: string) => void;
  readonly onRedoFile: (turn: TurnChanges, path: string) => void;
  readonly onOpenInIde: (path: string, line?: number) => void;
  readonly onReadFileLines?: (sessionId: SessionId, relPath: string) => Promise<readonly string[] | null>;
  readonly onSelectRange: (key: string, selection: DiffLineSelection | null) => void;
  readonly onStartComment: (entry: ReviewFileEntry, selection: DiffLineSelection) => void;
  readonly onCommentTextChange: (text: string) => void;
  readonly onCancelComment: () => void;
  readonly onSubmitComment: () => void;
  readonly onRemoveComment: (sessionId: SessionId, commentId: string) => void;
}

export const ReviewFileCard = memo(function ReviewFileCard({
  entry,
  diffState,
  viewMode,
  wrap,
  collapsed,
  actionDisabled,
  busyMode,
  disabledReason,
  scrollRoot,
  fileComments,
  selectedRange,
  draftComment,
  commentText,
  t,
  registerRef,
  onToggleCollapse,
  onRequestLoad,
  onRetry,
  onUndoFile,
  onRedoFile,
  onOpenInIde,
  onReadFileLines,
  onSelectRange,
  onStartComment,
  onCommentTextChange,
  onCancelComment,
  onSubmitComment,
  onRemoveComment,
}: ReviewFileCardProps) {
  const { turn, file } = entry;
  const sectionRef = useRef<HTMLElement | null>(null);
  const showLoadingSpinner = useLasting(diffState.status === "loading");

  const setSectionNode = useCallback(
    (node: HTMLElement | null) => {
      sectionRef.current = node;
      registerRef(entry.key, node);
    },
    [entry.key, registerRef],
  );

  // Lazy-load diffs beyond the initial eager batch once the real scroll root has mounted.
  useEffect(() => {
    if (collapsed || diffState.status !== "idle" || scrollRoot === null) return;
    const node = sectionRef.current;
    if (node === null) return;
    if (typeof IntersectionObserver === "undefined") {
      onRequestLoad(entry.key);
      return;
    }
    const observer = new IntersectionObserver(
      (records) => {
        if (records.some((record) => record.isIntersecting)) {
          onRequestLoad(entry.key);
          observer.disconnect();
        }
      },
      { root: scrollRoot, rootMargin: "600px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [collapsed, diffState.status, entry.key, onRequestLoad, scrollRoot]);

  const renderAfterLine = (target: DiffLineTarget) => {
    const matchingSaved = fileComments.filter((item) => item.side === target.side && item.endLine === target.line);
    const showComposer =
      draftComment !== null && draftComment.side === target.side && draftComment.endLine === target.line;

    if (matchingSaved.length === 0 && !showComposer) return null;

    return (
      <div className="flex flex-col gap-2 px-3 py-2.5 font-sans">
        {matchingSaved.map((item) => (
          <div
            key={item.id}
            data-slot="inline-review-comment"
            className="flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs shadow-xs"
          >
            <MessageSquareQuote className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="mb-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="font-mono font-medium text-foreground">
                  {formatLineRangeLabel(item.display, item.startLine, item.endLine)}
                </span>
                <span>·</span>
                <span>{item.side === "old" ? t("changes.review.sideOld") : t("changes.review.sideNew")}</span>
              </div>
              <p className="whitespace-pre-wrap text-foreground">{item.comment}</p>
            </div>
            <IconActionButton
              tooltip={t("changes.review.commentRemove")}
              size="icon-xs"
              className="shrink-0 text-muted-foreground hover:text-destructive"
              onClick={() => onRemoveComment(item.sessionId, item.id)}
            >
              <Trash2 className="size-3.5" />
            </IconActionButton>
          </div>
        ))}

        {showComposer && draftComment !== null ? (
          <div
            data-slot="inline-review-composer"
            className="flex flex-col gap-2 rounded-lg border border-foreground/20 bg-card p-2.5 shadow-sm"
          >
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span className="font-medium text-foreground">
                {t("changes.review.commentTitle", {
                  location: formatLineRangeLabel(file.display, draftComment.startLine, draftComment.endLine),
                })}
              </span>
              <span>{draftComment.side === "old" ? t("changes.review.sideOld") : t("changes.review.sideNew")}</span>
            </div>
            <Textarea
              autoFocus
              rows={2}
              value={commentText}
              placeholder={t("changes.review.commentPlaceholder")}
              className="min-h-14 resize-y text-xs"
              onChange={(event) => onCommentTextChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  onCancelComment();
                } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  onSubmitComment();
                }
              }}
            />
            <div className="flex items-center justify-end gap-1.5">
              <Button type="button" variant="ghost" size="xs" onClick={onCancelComment}>
                {t("changes.review.commentCancel")}
              </Button>
              <Button
                type="button"
                variant="default"
                size="xs"
                disabled={commentText.trim() === ""}
                onClick={onSubmitComment}
              >
                {t("changes.review.commentSubmit")}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <section
      ref={setSectionNode}
      data-slot="changes-file-section"
      data-file-path={file.path}
      data-turn-id={turn.turnId}
      className="scroll-mt-2.5 overflow-clip rounded-2xl border border-border/80 bg-background"
    >
      {/* Sticky collapsible file header */}
      <div
        data-slot="changes-file-header"
        className={cn(
          "sticky top-0 z-20 flex flex-wrap items-center gap-1.5 bg-secondary/70 px-2.5 py-1.5 text-xs backdrop-blur-[2px] dark:bg-card",
          collapsed ? "rounded-2xl" : "rounded-t-2xl border-b border-border/70",
        )}
      >
        <Button
          type="button"
          variant="plain"
          size="xs"
          aria-expanded={!collapsed}
          aria-label={
            collapsed
              ? t("changes.review.expandFile", { path: file.display })
              : t("changes.review.collapseFile", { path: file.display })
          }
          onClick={() => onToggleCollapse(entry.key)}
          className="h-auto min-w-36 flex-1 justify-start gap-1.5 rounded-xl px-1.5 py-0.5 text-left text-xs font-normal hover:bg-muted/60"
        >
          {collapsed ? (
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <FileStatusBadge status={file.status} />
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className={cn(
                    "flex min-w-0 items-baseline overflow-hidden font-mono text-xs",
                    file.state === "reverted" && "text-muted-foreground line-through",
                  )}
                />
              }
            >
              {(() => {
                const { dir, base } = splitFilePath(file.display);
                const reverted = file.state === "reverted";
                return (
                  <>
                    {dir !== "" ? <span className="min-w-0 truncate text-muted-foreground">{dir}</span> : null}
                    <span className={cn("max-w-full shrink-0 truncate font-medium", !reverted && "text-foreground")}>
                      {base}
                    </span>
                  </>
                );
              })()}
            </TooltipTrigger>
            <TooltipContent className="font-mono">{file.path}</TooltipContent>
          </Tooltip>
          {file.stored && file.binary !== true ? (
            <span className="shrink-0 font-mono text-xs tabular-nums">
              {file.additions !== null && file.additions > 0 ? (
                <span className="text-success">+{file.additions}</span>
              ) : null}
              {file.deletions !== null && file.deletions > 0 ? (
                <span className="ms-1 text-destructive">−{file.deletions}</span>
              ) : null}
            </span>
          ) : null}
        </Button>

        {fileComments.length > 0 ? (
          <Badge variant="secondary" className="gap-1">
            <MessageSquareQuote className="size-3" aria-hidden="true" />
            <span>{fileComments.length}</span>
          </Badge>
        ) : null}

        {file.origin === "unknown" ? (
          <Badge variant="outline">{t("changes.card.unknown")}</Badge>
        ) : file.origin === "command" ? (
          <Badge variant="outline">{t("changes.card.command")}</Badge>
        ) : null}
        {file.state === "reverted" ? <Badge variant="secondary">{t("changes.card.revertedBadge")}</Badge> : null}

        <div className="flex shrink-0 items-center gap-1">
          {file.stored
            ? (() => {
                const isApplied = file.state === "applied";
                const mode: "undo" | "redo" = isApplied ? "undo" : "redo";
                const isBusy = busyMode === mode;
                const btn = (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={actionDisabled}
                    focusableWhenDisabled={actionDisabled && disabledReason !== null}
                    onClick={() => (isApplied ? onUndoFile(turn, file.path) : onRedoFile(turn, file.path))}
                  >
                    {isBusy ? (
                      <Spinner className="size-3" />
                    ) : isApplied ? (
                      <Undo2 className="size-3" />
                    ) : (
                      <Redo2 className="size-3" />
                    )}
                    <span>{isApplied ? t("changes.review.undoFile") : t("changes.review.redoFile")}</span>
                  </Button>
                );
                return actionDisabled && disabledReason !== null ? (
                  <Tooltip>
                    <TooltipTrigger render={<span className="inline-flex">{btn}</span>} />
                    <TooltipContent>{disabledReason}</TooltipContent>
                  </Tooltip>
                ) : (
                  btn
                );
              })()
            : null}

          {file.status !== "deleted" ? (
            <IconActionButton
              tooltip={t("changes.review.openInIde")}
              size="icon-xs"
              className="size-6 text-muted-foreground hover:text-foreground"
              onClick={() =>
                onOpenInIde(file.path, selectedRange?.side === "new" ? selectedRange.startLine : undefined)
              }
            >
              <ExternalLink className="size-3.5" />
            </IconActionButton>
          ) : null}
        </div>
      </div>

      {/* Collapsible diff body */}
      {!collapsed ? (
        <div className="rounded-b-lg">
          {diffState.status === "idle" || diffState.status === "loading" ? (
            <output className="block min-h-16 px-4 py-3" aria-busy="true" aria-label={t("changes.review.loadingDiff")}>
              {showLoadingSpinner ? (
                <div className="space-y-2">
                  <Skeleton className="h-3.5 w-3/4" />
                  <Skeleton className="h-3.5 w-1/2" />
                  <Skeleton className="h-3.5 w-5/6" />
                </div>
              ) : null}
            </output>
          ) : diffState.status === "error" ? (
            <Empty className="border-0 py-6">
              <EmptyHeader>
                <EmptyTitle className="text-xs">{t("changes.review.diffFailed")}</EmptyTitle>
                <EmptyDescription className="max-w-md truncate font-mono text-xs">{diffState.message}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button type="button" variant="outline" size="xs" onClick={() => onRetry(entry.key)}>
                  {t("changes.review.retry")}
                </Button>
              </EmptyContent>
            </Empty>
          ) : diffState.diff.kind === "binary" ? (
            <Empty className="border-0 py-6">
              <EmptyHeader>
                <EmptyTitle className="text-xs">{t("changes.review.binaryTitle")}</EmptyTitle>
                <EmptyDescription className="text-xs">{t("changes.review.binaryDescription")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : diffState.diff.kind === "unavailable" ? (
            <Empty className="border-0 py-6">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <AlertTriangle className="text-warning" aria-hidden="true" />
                </EmptyMedia>
                <EmptyDescription className="text-xs">{unstoredText(t, diffState.diff.reason)}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : diffState.diff.hunks.length === 0 ? (
            <Empty className="border-0 py-6">
              <EmptyHeader>
                <EmptyDescription className="text-xs">{t("changes.review.noDiffLines")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="flex flex-col">
              {diffState.diff.coarse ? (
                <Alert variant="warning" className="rounded-none border-x-0 border-t-0 py-1.5">
                  <AlertTriangle aria-hidden="true" />
                  <AlertDescription className="text-xs">{t("changes.review.coarseNotice")}</AlertDescription>
                </Alert>
              ) : null}

              <DiffView
                className="overflow-x-auto overflow-y-hidden rounded-none rounded-b-lg border-0"
                hunks={diffState.diff.hunks}
                viewMode={viewMode}
                wrap={wrap}
                filePath={file.display}
                selectedRange={selectedRange}
                onSelectRange={(selection) => onSelectRange(entry.key, selection)}
                onAddComment={(selection) => onStartComment(entry, selection)}
                addCommentLabel={t("changes.review.addComment")}
                expandGapLabel={(count) => t("changes.review.expandGap", { count })}
                showMoreLabel={(count, total) => t("changes.review.showMoreRows", { count, total })}
                showAllLabel={(total) => t("changes.review.showAllRows", { total })}
                {...(onReadFileLines !== undefined && file.status !== "deleted" && file.state === "applied"
                  ? {
                      onExpandGap: async (gap) => {
                        const lines = await onReadFileLines(entry.turn.sessionId, file.display);
                        if (lines === null) return [];
                        return lines.slice(Math.max(0, gap.newStart - 1), gap.newEnd);
                      },
                    }
                  : {})}
                renderAfterLine={renderAfterLine}
              />
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
});
