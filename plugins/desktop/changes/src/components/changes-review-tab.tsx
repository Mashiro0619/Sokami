// Workbench panel tab (`changes.review`): file selector, Unified/Split Shiki DiffView, inline comments, and undo/redo.

import type { SessionId, TurnId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type { CurrentState } from "@sokami/desktop-sessions";
import type { ChangedFile, FileDiff, TurnChanges, UnstoredReason } from "@sokami/host-changes/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import {
  type DiffLineSelection,
  type DiffLineTarget,
  DiffView,
  type DiffViewMode,
} from "@sokami/ui-desktop/composed/diff-view";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  Columns2,
  ExternalLink,
  FileMinus,
  FilePen,
  FilePlus,
  GitCompareArrows,
  MessageSquareQuote,
  Redo2,
  Rows2,
  Send,
  Trash2,
  Undo2,
  WrapText,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReviewTabActions } from "../entries.ts";
import type { DiffModeSetting } from "../settings.ts";
import { type ChangesStore, formatLineRangeLabel, turnRevisionKey } from "../store.ts";
import { ConflictDialog, type ConflictDialogState } from "./conflict-dialog.tsx";

export interface ChangesReviewTabDeps {
  readonly store: ChangesStore;
  readonly currentSource: Source<CurrentState>;
  readonly connectionSource: Source<ConnectionState>;
  readonly diffModeSource: Source<DiffModeSetting | undefined>;
  readonly t: Translate;
  readonly actions: ReviewTabActions;
}

type DiffLoadState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly diff: FileDiff }
  | { readonly status: "error"; readonly message: string };

function FileStatusBadge({ status }: { status: ChangedFile["status"] }) {
  if (status === "added") return <FilePlus className="size-3.5 shrink-0 text-success" aria-hidden="true" />;
  if (status === "deleted") return <FileMinus className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />;
  return <FilePen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

function unstoredText(t: Translate, reason: UnstoredReason): string {
  if (reason === "oversized") return t("changes.review.unavailableOversized");
  if (reason === "budget") return t("changes.review.unavailableBudget");
  return t("changes.review.unavailableIncomplete");
}

function readParamString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function ChangesReviewTab({ tab, deps }: PanelTabComponentProps & { readonly deps: ChangesReviewTabDeps }) {
  const { store, currentSource, connectionSource, diffModeSource, t, actions } = deps;
  const changesState = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const currentState = useSyncExternalStore(currentSource.subscribe, currentSource.getSnapshot);
  const connection = useSyncExternalStore(connectionSource.subscribe, connectionSource.getSnapshot);
  const diffMode = useSyncExternalStore(diffModeSource.subscribe, diffModeSource.getSnapshot) ?? "unified";

  const connected = connection.state === "connected";
  const paramSessionId = readParamString(tab.params.sessionId) as SessionId | undefined;
  const paramTurnId = readParamString(tab.params.turnId) as TurnId | undefined;
  const paramPath = readParamString(tab.params.path);

  const activeSessionId: SessionId | null =
    paramSessionId ?? (currentState.current?.kind === "session" ? currentState.current.sessionId : null);

  const sessionTurns: readonly TurnChanges[] = useMemo(() => {
    if (activeSessionId === null) return [];
    return (changesState.bySession[activeSessionId] ?? []).filter((item) => item.files.length > 0);
  }, [activeSessionId, changesState.bySession]);

  const [selectedTurnId, setSelectedTurnId] = useState<TurnId | null>(paramTurnId ?? null);
  const [selectedPath, setSelectedPath] = useState<string | null>(paramPath ?? null);
  const [wrap, setWrap] = useState(false);
  const [diffState, setDiffState] = useState<DiffLoadState>({ status: "idle" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [selectedRange, setSelectedRange] = useState<DiffLineSelection | null>(null);
  const [draftComment, setDraftComment] = useState<DiffLineSelection | null>(null);
  const [commentText, setCommentText] = useState("");
  const [busyMode, setBusyMode] = useState<"undo" | "redo" | null>(null);
  const [conflict, setConflict] = useState<ConflictDialogState | null>(null);
  const requestSeq = useRef(0);

  // Sync explicit panel params when user clicks a turn card or file row.
  useEffect(() => {
    if (paramTurnId !== undefined) setSelectedTurnId(paramTurnId);
    if (paramPath !== undefined) setSelectedPath(paramPath);
  }, [paramTurnId, paramPath]);

  const activeTurn: TurnChanges | null = useMemo(() => {
    if (sessionTurns.length === 0) return null;
    if (selectedTurnId !== null) {
      const matched = sessionTurns.find((item) => item.turnId === selectedTurnId);
      if (matched !== undefined) return matched;
    }
    return sessionTurns.at(-1) ?? null;
  }, [sessionTurns, selectedTurnId]);

  const activeFile: ChangedFile | null = useMemo(() => {
    if (activeTurn === null || activeTurn.files.length === 0) return null;
    if (selectedPath !== null) {
      const matched = activeTurn.files.find((file) => file.path === selectedPath);
      if (matched !== undefined) return matched;
    }
    return activeTurn.files[0] ?? null;
  }, [activeTurn, selectedPath]);

  const turnRev =
    activeTurn === null ? 0 : (changesState.revisions[turnRevisionKey(activeTurn.sessionId, activeTurn.turnId)] ?? 0);

  const sessionRunning =
    activeTurn !== null &&
    currentState.view?.sessionId === activeTurn.sessionId &&
    currentState.view.turns.at(-1)?.status === "running";

  // Reset transient selection/draft when switching files or turns.
  // biome-ignore lint/correctness/useExhaustiveDependencies: explicit reset when target file changes.
  useEffect(() => {
    setSelectedRange(null);
    setDraftComment(null);
    setCommentText("");
  }, [activeTurn?.sessionId, activeTurn?.turnId, activeFile?.path]);

  // Fetch file diff whenever target file, revision, or retry nonce changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: turnRev & reloadNonce intentionally re-trigger diff fetch.
  useEffect(() => {
    if (activeTurn === null || activeFile === null) {
      setDiffState({ status: "idle" });
      return;
    }
    const seq = ++requestSeq.current;
    setDiffState({ status: "loading" });
    void actions
      .loadDiff(activeTurn.sessionId, activeTurn.turnId, activeFile.path)
      .then((diff) => {
        if (requestSeq.current !== seq) return;
        setDiffState({ status: "ready", diff });
      })
      .catch((error: unknown) => {
        if (requestSeq.current !== seq) return;
        const message = error instanceof Error ? error.message : String(error);
        setDiffState({ status: "error", message });
      });
  }, [activeTurn?.sessionId, activeTurn?.turnId, activeFile?.path, turnRev, reloadNonce, actions]);

  const sessionComments = useMemo(() => {
    if (activeSessionId === null) return [];
    return changesState.comments.filter((item) => item.sessionId === activeSessionId);
  }, [activeSessionId, changesState.comments]);

  const fileComments = useMemo(() => {
    if (activeTurn === null || activeFile === null) return [];
    return sessionComments.filter((item) => item.turnId === activeTurn.turnId && item.path === activeFile.path);
  }, [sessionComments, activeTurn, activeFile]);

  const runAction = async (mode: "undo" | "redo", paths?: string[], force = false): Promise<void> => {
    if (activeTurn === null) return;
    setBusyMode(mode);
    try {
      const result =
        mode === "undo"
          ? await actions.undo(activeTurn.sessionId, activeTurn.turnId, paths, force)
          : await actions.redo(activeTurn.sessionId, activeTurn.turnId, paths, force);
      if (result === null) return;
      if (!force && result.conflictCount > 0) {
        setConflict({
          mode,
          items: result.results.filter((item) => item.outcome === "conflict"),
          ...(paths !== undefined ? { paths } : {}),
        });
      } else {
        setConflict(null);
      }
    } finally {
      setBusyMode(null);
    }
  };

  const submitComment = (): void => {
    if (activeTurn === null || activeFile === null || draftComment === null) return;
    const trimmed = commentText.trim();
    if (trimmed === "") return;
    actions.addComment({
      sessionId: activeTurn.sessionId,
      turnId: activeTurn.turnId,
      path: activeFile.path,
      display: activeFile.display,
      side: draftComment.side,
      startLine: draftComment.startLine,
      endLine: draftComment.endLine,
      lines: draftComment.lines,
      comment: trimmed,
    });
    setDraftComment(null);
    setCommentText("");
  };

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
              <div className="mb-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span className="font-mono font-medium text-foreground">
                  {formatLineRangeLabel(item.display, item.startLine, item.endLine)}
                </span>
                <span>·</span>
                <span>{item.side === "old" ? t("changes.review.sideOld") : t("changes.review.sideNew")}</span>
              </div>
              <p className="whitespace-pre-wrap text-foreground">{item.comment}</p>
            </div>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("changes.review.commentRemove")}
                    className="shrink-0 text-muted-foreground hover:text-destructive"
                    onClick={() => actions.removeComment(item.sessionId, item.id)}
                  />
                }
              >
                <Trash2 className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent>{t("changes.review.commentRemove")}</TooltipContent>
            </Tooltip>
          </div>
        ))}

        {showComposer && activeFile !== null && draftComment !== null ? (
          <div
            data-slot="inline-review-composer"
            className="flex flex-col gap-2 rounded-lg border border-foreground/20 bg-card p-2.5 shadow-sm"
          >
            <div className="flex items-center justify-between text-[11.5px] text-muted-foreground">
              <span className="font-medium text-foreground">
                {t("changes.review.commentTitle", {
                  location: formatLineRangeLabel(activeFile.display, draftComment.startLine, draftComment.endLine),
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
              onChange={(event) => setCommentText(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  setDraftComment(null);
                  setCommentText("");
                } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  submitComment();
                }
              }}
            />
            <div className="flex items-center justify-end gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  setDraftComment(null);
                  setCommentText("");
                }}
              >
                {t("changes.review.commentCancel")}
              </Button>
              <Button
                type="button"
                variant="default"
                size="xs"
                disabled={commentText.trim() === ""}
                onClick={submitComment}
              >
                {t("changes.review.commentSubmit")}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  if (activeTurn === null || activeFile === null) {
    return (
      <div className="flex size-full items-center justify-center p-6">
        <Empty>
          <EmptyMedia variant="icon">
            <GitCompareArrows className="size-4" />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{t("changes.review.emptyTitle")}</EmptyTitle>
            <EmptyDescription>{t("changes.review.emptyDescription")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const actionDisabled = !connected || sessionRunning || busyMode !== null;
  const activeTurnIndex = sessionTurns.findIndex((item) => item.turnId === activeTurn.turnId);
  const turnDisplayLabel = t("changes.review.turnLabel", { index: activeTurnIndex + 1 });

  return (
    <div data-slot="changes-review-tab" className="@container flex size-full min-h-0 flex-col bg-background">
      {/* Top toolbar */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-2.5 py-2">
        {sessionTurns.length > 1 ? (
          <Select
            value={activeTurn.turnId}
            onValueChange={(next) => {
              if (next !== null) {
                setSelectedTurnId(next as TurnId);
                setSelectedPath(null);
              }
            }}
          >
            <SelectTrigger size="sm" className="h-7 w-auto min-w-28 text-xs">
              <SelectValue>{turnDisplayLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent align="start">
              {sessionTurns.map((item, idx) => (
                <SelectItem key={item.turnId} value={item.turnId}>
                  {t("changes.review.turnLabel", { index: idx + 1 })} (
                  {t("changes.review.filesCount", { count: item.files.length })})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span className="px-1 text-xs font-medium text-muted-foreground">
            {t("changes.review.filesCount", { count: activeTurn.files.length })}
          </span>
        )}

        <span className="inline-flex items-center gap-1 font-mono text-[11.5px] tabular-nums">
          {activeTurn.additions > 0 ? <span className="text-success">+{activeTurn.additions}</span> : null}
          {activeTurn.deletions > 0 ? <span className="text-destructive">−{activeTurn.deletions}</span> : null}
        </span>

        <div className="ms-auto flex flex-wrap items-center gap-1">
          <ToggleGroup
            spacing={0}
            size="sm"
            variant="outline"
            value={[diffMode]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "unified" || next === "split") actions.setDiffMode(next as DiffViewMode);
            }}
          >
            <ToggleGroupItem value="unified" className="h-7 gap-1 px-2 text-xs">
              <Rows2 className="size-3.5" />
              <span>{t("changes.review.modeUnified")}</span>
            </ToggleGroupItem>
            <ToggleGroupItem value="split" className="h-7 gap-1 px-2 text-xs">
              <Columns2 className="size-3.5" />
              <span>{t("changes.review.modeSplit")}</span>
            </ToggleGroupItem>
          </ToggleGroup>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant={wrap ? "secondary" : "ghost"}
                  size="icon-sm"
                  className="size-7"
                  aria-label={t("changes.review.wrap")}
                  aria-pressed={wrap}
                  onClick={() => setWrap((prev) => !prev)}
                />
              }
            >
              <WrapText className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent>{t("changes.review.wrap")}</TooltipContent>
          </Tooltip>

          {activeTurn.canUndo ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-7 gap-1 px-2 text-xs"
              disabled={actionDisabled}
              onClick={() => void runAction("undo")}
            >
              {busyMode === "undo" ? <Spinner className="size-3" /> : <Undo2 className="size-3.5" />}
              <span>{t("changes.review.undoTurn")}</span>
            </Button>
          ) : null}

          {activeTurn.canRedo ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-7 gap-1 px-2 text-xs"
              disabled={actionDisabled}
              onClick={() => void runAction("redo")}
            >
              {busyMode === "redo" ? <Spinner className="size-3" /> : <Redo2 className="size-3.5" />}
              <span>{t("changes.review.redoTurn")}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {/* Pending review comments bar */}
      {sessionComments.length > 0 ? (
        <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs">
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <MessageSquareQuote className="size-3.5 text-foreground" aria-hidden="true" />
            <span>{t("changes.review.pendingComments", { count: sessionComments.length })}</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-6 gap-1 px-2 text-[11.5px]"
            onClick={actions.focusComposer}
          >
            <Send className="size-3" />
            <span>{t("changes.review.focusComposer")}</span>
          </Button>
        </div>
      ) : null}

      {/* Responsive body: stacked below @2xl (672px), two-column sidebar + diff above @2xl */}
      <div className="grid min-h-0 flex-1 grid-rows-[auto_1fr] @2xl:grid-cols-[220px_1fr] @2xl:grid-rows-1">
        {/* File list */}
        <div className="max-h-36 overflow-y-auto border-b border-border bg-muted/20 p-1.5 @2xl:max-h-none @2xl:border-r @2xl:border-b-0">
          <div className="flex flex-col gap-0.5">
            {activeTurn.files.map((file) => {
              const isSelected = file.path === activeFile.path;
              const commentCount = sessionComments.filter(
                (item) => item.turnId === activeTurn.turnId && item.path === file.path,
              ).length;
              return (
                <button
                  key={file.path}
                  type="button"
                  aria-current={isSelected ? "true" : undefined}
                  className={cn(
                    "flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                    isSelected
                      ? "bg-accent text-accent-foreground font-medium"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                  onClick={() => setSelectedPath(file.path)}
                >
                  <FileStatusBadge status={file.status} />
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate font-mono text-[11.5px]",
                      file.state === "reverted" && "line-through opacity-75",
                    )}
                    title={file.display}
                  >
                    {file.display}
                  </span>
                  {commentCount > 0 ? (
                    <Badge variant="secondary" className="h-4 min-w-4 px-1 text-[10px]">
                      {commentCount}
                    </Badge>
                  ) : null}
                  {file.stored && file.binary !== true ? (
                    <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
                      {file.additions !== null && file.additions > 0 ? (
                        <span className="text-success">+{file.additions}</span>
                      ) : null}
                      {file.deletions !== null && file.deletions > 0 ? (
                        <span className="ms-1 text-destructive">−{file.deletions}</span>
                      ) : null}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        {/* Selected file header + diff body */}
        <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
          <div className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/15 px-3 py-1.5 text-xs">
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium" title={activeFile.path}>
              {activeFile.display}
            </span>
            {activeFile.state === "reverted" ? (
              <Badge variant="secondary" className="h-5 px-1.5 text-[10.5px] font-normal">
                {t("changes.card.revertedBadge")}
              </Badge>
            ) : null}
            <div className="flex shrink-0 items-center gap-1">
              {activeFile.stored ? (
                activeFile.state === "applied" ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-6 gap-1 px-2 text-[11.5px]"
                    disabled={actionDisabled}
                    onClick={() => void runAction("undo", [activeFile.path])}
                  >
                    <Undo2 className="size-3" />
                    <span>{t("changes.review.undoFile")}</span>
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-6 gap-1 px-2 text-[11.5px]"
                    disabled={actionDisabled}
                    onClick={() => void runAction("redo", [activeFile.path])}
                  >
                    <Redo2 className="size-3" />
                    <span>{t("changes.review.redoFile")}</span>
                  </Button>
                )
              ) : null}

              {activeFile.status !== "deleted" ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className="size-6 text-muted-foreground hover:text-foreground"
                        aria-label={t("changes.review.openInIde")}
                        onClick={() => actions.openInIde(activeFile.path, selectedRange?.startLine)}
                      />
                    }
                  >
                    <ExternalLink className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipContent>{t("changes.review.openInIde")}</TooltipContent>
                </Tooltip>
              ) : null}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-auto p-2.5">
            {diffState.status === "loading" || diffState.status === "idle" ? (
              <div className="flex h-40 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Spinner className="size-4" />
                <span>{t("changes.review.loadingDiff")}</span>
              </div>
            ) : diffState.status === "error" ? (
              <div className="flex h-40 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
                <span>{t("changes.review.diffFailed")}</span>
                <span className="max-w-sm truncate font-mono text-[11px]">{diffState.message}</span>
                <Button type="button" variant="outline" size="xs" onClick={() => setReloadNonce((n) => n + 1)}>
                  {t("changes.review.retry")}
                </Button>
              </div>
            ) : diffState.diff.kind === "binary" ? (
              <div className="flex h-48 items-center justify-center p-4">
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>{t("changes.review.binaryTitle")}</EmptyTitle>
                    <EmptyDescription>{t("changes.review.binaryDescription")}</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </div>
            ) : diffState.diff.kind === "unavailable" ? (
              <div className="flex h-48 items-center justify-center p-4">
                <Empty>
                  <EmptyMedia variant="icon">
                    <AlertTriangle className="size-4" />
                  </EmptyMedia>
                  <EmptyHeader>
                    <EmptyTitle>{t("changes.card.unstored")}</EmptyTitle>
                    <EmptyDescription>{unstoredText(t, diffState.diff.reason)}</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </div>
            ) : diffState.diff.hunks.length === 0 ? (
              <div className="flex h-40 items-center justify-center text-xs text-muted-foreground">
                {t("changes.review.noDiffLines")}
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {diffState.diff.coarse ? (
                  <div className="flex items-center gap-1.5 rounded-lg border border-border bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground">
                    <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                    <span>{t("changes.review.coarseNotice")}</span>
                  </div>
                ) : null}

                <DiffView
                  hunks={diffState.diff.hunks}
                  viewMode={diffMode}
                  wrap={wrap}
                  filePath={activeFile.display}
                  selectedRange={selectedRange}
                  onSelectRange={setSelectedRange}
                  onAddComment={(selection) => {
                    setDraftComment(selection);
                    setCommentText("");
                  }}
                  addCommentLabel={t("changes.review.addComment")}
                  renderAfterLine={renderAfterLine}
                />
              </div>
            )}
          </div>
        </div>
      </div>

      <ConflictDialog
        state={conflict}
        busy={busyMode !== null}
        t={t}
        onClose={() => setConflict(null)}
        onForceConfirm={() => {
          if (conflict !== null) void runAction(conflict.mode, conflict.paths, true);
        }}
      />
    </div>
  );
}
