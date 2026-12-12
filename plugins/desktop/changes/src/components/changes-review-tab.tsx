// Workbench panel tab (`changes.review`): PR-style continuous all-files diff review, sidebar jump outline, inline comments, and undo/redo.

import type { SessionId, TurnId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type { CurrentState } from "@sokami/desktop-sessions";
import type { TurnChanges } from "@sokami/host-changes/protocol";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import {
  type GroupImperativeHandle,
  type LayoutChangedMeta,
  type PanelImperativeHandle,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@sokami/ui-desktop/components/resizable";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Toggle } from "@sokami/ui-desktop/components/toggle";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import type { DiffLineSelection, DiffViewMode } from "@sokami/ui-desktop/composed/diff-view";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useVirtualRows } from "@sokami/ui-desktop/hooks/use-virtual-rows";

import {
  ArrowLeftRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  FolderTree,
  GitCompareArrows,
  List,
  MessageSquareQuote,
  PanelLeft,
  PanelRight,
  Redo2,
  Rows2,
  Send,
  Undo2,
  WrapText,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReviewTabActions } from "../entries.ts";
import { hasNestedFolders } from "../file-tree.ts";
import { type DiffLoadState, ReviewDiffs } from "../review-diffs.ts";
import { draftKey, type ReviewDrafts } from "../review-drafts.ts";
import {
  ALL_TURNS_VALUE,
  areAllFilesCollapsed,
  buildReviewEntries,
  clampFileListWidth,
  FILE_LIST_WIDTH,
  fileItemKey,
  formatBusyActionKey,
  maxFileListWidthForContainer,
  orderEntriesForLoading,
  type ReviewFileEntry,
  type ReviewTurnSelection,
  toggleCollapseAll,
} from "../review-helpers.ts";
import type { DiffModeSetting, FileListSideSetting } from "../settings.ts";
import {
  type ChangesStore,
  canBulkUndo,
  formatLineRangeLabel,
  type InlineReviewComment,
  reviewLines,
  turnRevisionKey,
} from "../store.ts";
import { ConflictDialog, type ConflictDialogState } from "./conflict-dialog.tsx";
import { ReviewFileCard } from "./review-file-card.tsx";
import { ReviewOutline } from "./review-outline.tsx";

export interface ChangesReviewTabDeps {
  readonly store: ChangesStore;
  readonly drafts: ReviewDrafts;
  readonly currentSource: Source<CurrentState>;
  readonly connectionSource: Source<ConnectionState>;
  readonly diffModeSource: Source<DiffModeSetting | undefined>;
  readonly fileListWidthSource: Source<number | undefined>;
  readonly fileListSideSource: Source<FileListSideSetting | undefined>;
  readonly t: Translate;
  readonly actions: ReviewTabActions;
}

const IDLE_DIFF_STATE: DiffLoadState = { status: "idle" };
const EMPTY_COMMENTS: readonly InlineReviewComment[] = [];

interface ActiveConflictState {
  readonly turn: TurnChanges;
  readonly dialog: ConflictDialogState;
}

function readParamString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function withDisabledTooltip(button: ReactNode, disabled: boolean, reason: string | null): ReactNode {
  if (!disabled || reason === null) return button;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex">{button}</span>} />
      <TooltipContent>{reason}</TooltipContent>
    </Tooltip>
  );
}

export function ChangesReviewTab({
  tab,
  active,
  t,
  updateTab,
  useSource,
  deps,
}: PanelTabComponentProps & { readonly deps: ChangesReviewTabDeps }) {
  const { store, currentSource, connectionSource, diffModeSource, fileListWidthSource, fileListSideSource, actions } =
    deps;
  const changesState = useSource(store);
  const { drafts } = deps;
  const draftMap = useSource(drafts.source);
  const currentState = useSource(currentSource);
  const connection = useSource(connectionSource);
  const diffMode = useSource(diffModeSource) ?? "unified";
  const savedFileListWidth = useSource(fileListWidthSource) ?? FILE_LIST_WIDTH.initial;
  const fileListSide = useSource(fileListSideSource) ?? "left";
  const fileListId = useId();

  const connected = connection.state === "connected";
  const paramSessionId = readParamString(tab.params.sessionId) as SessionId | undefined;
  const paramTurnId = readParamString(tab.params.turnId) as TurnId | undefined;
  const paramPath = readParamString(tab.params.path);

  const currentSessionId: SessionId | null =
    currentState.current?.kind === "session" ? currentState.current.sessionId : null;
  // Track which conversation session was active when `tab.params` was last stamped (no render-time ref mutation).
  // Once the user switches to a different session (or opens New Session), follow the live session and clear stale
  // persisted `tab.params` so the review panel never displays or restores diffs from a previous session.
  const [pinState, setPinState] = useState<{
    readonly paramsRef: typeof tab.params;
    readonly openedFromCurrent: SessionId | null;
  }>(() => ({
    paramsRef: tab.params,
    openedFromCurrent: currentSessionId,
  }));
  const isFreshParams = pinState.paramsRef !== tab.params;
  const hasNavParams = paramSessionId !== undefined || paramTurnId !== undefined || paramPath !== undefined;
  const isDetached = !isFreshParams && hasNavParams && currentSessionId !== pinState.openedFromCurrent;

  const activeSessionId: SessionId | null =
    paramSessionId !== undefined && !isDetached ? paramSessionId : currentSessionId;

  const sessionTurns: readonly TurnChanges[] = useMemo(() => {
    if (activeSessionId === null) return [];
    return (changesState.bySession[activeSessionId] ?? []).filter((item) => item.files.length > 0);
  }, [activeSessionId, changesState.bySession]);

  const [selectedTurnId, setSelectedTurnId] = useState<ReviewTurnSelection | null>(paramTurnId ?? null);
  const [activeFileKey, setActiveFileKey] = useState<string | null>(
    paramTurnId !== undefined && paramPath !== undefined ? fileItemKey(paramTurnId, paramPath) : null,
  );
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  const [bodyWidth, setBodyWidth] = useState(0);
  const fileListPanelRef = useRef<PanelImperativeHandle | null>(null);
  const [wrap, setWrap] = useState(false);
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const loader = useMemo(() => new ReviewDiffs(actions.loadDiff), [actions.loadDiff]);
  const loaded = useSource(loader.source);

  const [selectedLine, setSelectedLine] = useState<{
    readonly key: string;
    readonly range: DiffLineSelection;
  } | null>(null);
  const [draftComment, setDraftComment] = useState<{
    readonly slot?: string;
    readonly entry: ReviewFileEntry;
    readonly range: DiffLineSelection;
  } | null>(null);
  useEffect(() => {
    if (activeSessionId) drafts.load(activeSessionId);
  }, [activeSessionId, drafts]);
  const sessionDrafts = useMemo(
    () => [...draftMap].filter(([, draft]) => draft.sessionId === activeSessionId),
    [draftMap, activeSessionId],
  );
  const activeDraft = useMemo(() => {
    if (!draftComment) return null;
    const { entry, range } = draftComment;
    return {
      ...range,
      sessionId: entry.turn.sessionId,
      turnId: entry.turn.turnId,
      path: entry.file.path,
      display: entry.file.display,
    };
  }, [draftComment]);
  const slot = draftComment?.slot ?? (activeDraft ? draftKey(activeDraft) : undefined);
  const commentText = slot ? (draftMap.get(slot)?.text ?? "") : "";
  const setCommentText = useCallback(
    (text: string) => {
      if (activeDraft) drafts.set({ ...activeDraft, text }, slot);
    },
    [drafts, activeDraft, slot],
  );
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [activeConflict, setActiveConflict] = useState<ActiveConflictState | null>(null);
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
  const [pendingScrollTarget, setPendingScrollTarget] = useState<{
    readonly key: string;
    readonly nonce: number;
  } | null>(
    paramTurnId !== undefined && paramPath !== undefined
      ? { key: fileItemKey(paramTurnId, paramPath), nonce: 0 }
      : null,
  );
  const [pendingUnresolvedPath, setPendingUnresolvedPath] = useState<string | null>(
    paramTurnId === undefined && paramPath !== undefined ? paramPath : null,
  );

  const resolved = useMemo(() => buildReviewEntries(sessionTurns, selectedTurnId), [sessionTurns, selectedTurnId]);
  const { scope, activeTurns, singleTurn, entries, totalAdditions, totalDeletions } = resolved;

  const activateTargetKey = useCallback((key: string) => {
    setActiveFileKey(key);
    setCollapsedKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setPendingScrollTarget((prev) => ({ key, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  useEffect(() => () => loader.reset(), [loader]);

  // Keep `pinState` synced with explicit `tab.params` navigation and clear persisted params on session switch.
  useEffect(() => {
    if (isFreshParams) {
      setPinState({ paramsRef: tab.params, openedFromCurrent: currentSessionId });
      return;
    }
    if (!isDetached) return;
    setSelectedTurnId(null);
    setActiveFileKey(null);
    setPendingScrollTarget(null);
    setPendingUnresolvedPath(null);
    updateTab({ params: {} });
  }, [currentSessionId, isDetached, isFreshParams, tab.params, updateTab]);

  // Reset per-session transient caches when switching sessions.
  // biome-ignore lint/correctness/useExhaustiveDependencies: explicit reset when session changes.
  useEffect(() => {
    loader.reset();
    setCollapsedKeys(new Set());
    setSelectedLine(null);
    setDraftComment(null);
    setActiveConflict(null);
    if (isDetached || paramTurnId === undefined) setSelectedTurnId(null);
    if (isDetached || paramPath === undefined) {
      setActiveFileKey(null);
      setPendingScrollTarget(null);
      setPendingUnresolvedPath(null);
    }
  }, [activeSessionId]);

  // Sync explicit panel params when user clicks a turn card or file row in conversation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: tab.params reference updates on explicit navigation.
  useEffect(() => {
    if (paramTurnId !== undefined) setSelectedTurnId(paramTurnId);
    if (paramPath !== undefined) {
      if (paramTurnId !== undefined) {
        setPendingUnresolvedPath(null);
        activateTargetKey(fileItemKey(paramTurnId, paramPath));
      } else {
        setPendingUnresolvedPath(paramPath);
      }
      return;
    }
    setPendingUnresolvedPath(null);
    if (paramTurnId !== undefined) {
      setPendingScrollTarget(null);
      setActiveFileKey(null);
      setSelectedLine(null);
      setDraftComment(null);
      scrollRoot?.scrollTo({ top: 0 });
    }
  }, [tab.params, paramTurnId, paramPath, activateTargetKey]);

  // Resolve deep-linked `path` without `turnId` as soon as `sessionTurns` hydrates.
  useEffect(() => {
    if (pendingUnresolvedPath === null) return;
    const targetTurn = singleTurn ?? sessionTurns.at(-1);
    if (targetTurn === undefined) return;
    const key = fileItemKey(targetTurn.turnId, pendingUnresolvedPath);
    setPendingUnresolvedPath(null);
    activateTargetKey(key);
  }, [pendingUnresolvedPath, singleTurn, sessionTurns, activateTargetKey]);

  const positions = useMemo(() => new Map(entries.map((entry, index) => [entry.key, index])), [entries]);
  const effectiveActiveFileKey =
    activeFileKey && positions.has(activeFileKey) ? activeFileKey : (entries[0]?.key ?? null);
  const [fileListView, setFileListView] = useState<"tree" | "flat">("tree");
  const getRowKey = useCallback(
    (index: number) => `${activeSessionId}:${entries[index]?.key ?? index}`,
    [entries, activeSessionId],
  );
  const virtual = useVirtualRows({
    count: entries.length,
    getScrollElement: () => scrollRoot,
    getKey: getRowKey,
    pinnedIndex: draftComment ? (positions.get(draftComment.entry.key) ?? -1) : -1,
    rowHeight: 188,
    overscan: 2,
    deferMeasurements: true,
  });
  const rows = virtual.getVirtualItems();
  const visibleEntries = useMemo(
    () =>
      rows.flatMap((row) => {
        const entry = entries[row.index];
        return entry ? [entry] : [];
      }),
    [entries, rows],
  );

  useEffect(() => {
    if (!active || !scrollRoot || !pendingScrollTarget) return;
    const index = positions.get(pendingScrollTarget.key);
    if (index === undefined) return;
    virtual.scrollToIndex(index, { align: "start", behavior: "instant" });
    setPendingScrollTarget(null);
  }, [active, pendingScrollTarget, scrollRoot, positions, virtual]);

  useEffect(() => {
    const priority = pendingScrollTarget?.key ?? effectiveActiveFileKey;
    const requested = orderEntriesForLoading(visibleEntries, priority).filter((entry) => !collapsedKeys.has(entry.key));
    loader.update(
      !connected || !active
        ? []
        : requested.map((entry) => ({
            key: entry.key,
            path: entry.file.path,
            sessionId: entry.turn.sessionId,
            turnId: entry.turn.turnId,
            revision: changesState.revisions[turnRevisionKey(entry.turn.sessionId, entry.turn.turnId)] ?? 0,
          })),
    );
  }, [
    loader,
    connected,
    active,
    pendingScrollTarget,
    effectiveActiveFileKey,
    visibleEntries,
    collapsedKeys,
    changesState.revisions,
  ]);

  // TanStack maintains the measured offsets. No DOM or full-file scan is necessary during scroll.
  useEffect(() => {
    if (!active || !scrollRoot || !entries.length) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const row = virtual.getVirtualItemForOffset(scrollRoot.scrollTop + 30);
        const key = row && entries[row.index]?.key;
        if (key) setActiveFileKey(key);
      });
    };
    scrollRoot.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scrollRoot.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [active, scrollRoot, entries, virtual]);

  const sessionComments = useMemo(() => {
    if (activeSessionId === null) return EMPTY_COMMENTS;
    return changesState.comments.filter((item) => item.sessionId === activeSessionId);
  }, [activeSessionId, changesState.comments]);

  const commentsByFileKey = useMemo(() => {
    const map = new Map<string, InlineReviewComment[]>();
    for (const comment of sessionComments) {
      const key = fileItemKey(comment.turnId, comment.path);
      const list = map.get(key);
      if (list === undefined) map.set(key, [comment]);
      else list.push(comment);
    }
    return map;
  }, [sessionComments]);

  const sessionRunning =
    activeSessionId !== null &&
    currentState.view?.sessionId === activeSessionId &&
    currentState.view.turns.at(-1)?.status === "running";

  const disabledReason: string | null = !connected
    ? t("changes.review.disabledDisconnected")
    : sessionRunning
      ? t("changes.review.disabledTurnRunning")
      : null;

  const handleToggleCollapse = useCallback((key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const handleRetryFile = useCallback((key: string) => loader.retry(key), [loader]);
  const jumpToFile = activateTargetKey;

  const runAction = useCallback(
    async (turn: TurnChanges, mode: "undo" | "redo", paths?: string[], force = false): Promise<void> => {
      const key = formatBusyActionKey(turn.turnId, mode, paths);
      setBusyActionKey(key);
      try {
        const result =
          mode === "undo"
            ? await actions.undo(turn.sessionId, turn.turnId, paths, force)
            : await actions.redo(turn.sessionId, turn.turnId, paths, force);
        if (result === null) return;
        if (!force && result.conflictCount > 0) {
          setActiveConflict({
            turn,
            dialog: {
              mode,
              items: result.results.filter((item) => item.outcome === "conflict"),
              ...(paths !== undefined ? { paths } : {}),
            },
          });
        } else {
          setActiveConflict(null);
        }
      } finally {
        setBusyActionKey(null);
      }
    },
    [actions],
  );

  const handleUndoFile = useCallback(
    (turn: TurnChanges, path: string) => {
      void runAction(turn, "undo", [path]);
    },
    [runAction],
  );

  const handleRedoFile = useCallback(
    (turn: TurnChanges, path: string) => {
      void runAction(turn, "redo", [path]);
    },
    [runAction],
  );

  const handleOpenInIde = useCallback(
    (path: string, line?: number) => {
      actions.openInIde(path, line);
    },
    [actions],
  );

  const handleSelectRange = useCallback((key: string, selection: DiffLineSelection | null) => {
    setSelectedLine(selection === null ? null : { key, range: selection });
  }, []);

  const handleStartComment = useCallback((entry: ReviewFileEntry, selection: DiffLineSelection, savedSlot?: string) => {
    setSelectedLine({ key: entry.key, range: selection });
    setDraftComment({
      entry,
      ...(savedSlot ? { slot: savedSlot } : {}),
      range: {
        side: selection.side,
        startLine: selection.startLine,
        endLine: selection.endLine,
        lines: reviewLines(selection.lines),
      },
    });
  }, []);

  const handleCancelComment = useCallback(() => {
    setDraftComment(null);
  }, []);

  const handleSubmitComment = useCallback(() => {
    if (draftComment === null || !activeDraft) return;
    const trimmed = commentText.trim();
    if (trimmed === "") return;
    const { entry, range } = draftComment;
    actions.addComment(
      {
        sessionId: entry.turn.sessionId,
        turnId: entry.turn.turnId,
        path: entry.file.path,
        display: entry.file.display,
        side: range.side,
        startLine: range.startLine,
        endLine: range.endLine,
        lines: range.lines,
        comment: trimmed,
      },
      drafts.transfer({ ...activeDraft, text: commentText }, slot),
    );
    setDraftComment(null);
  }, [actions, commentText, draftComment, activeDraft, drafts, slot]);

  const handleRemoveComment = useCallback(
    (sessionId: SessionId, commentId: string) => {
      actions.removeComment(sessionId, commentId);
    },
    [actions],
  );

  // Measure review body width to switch between stacked (<672px / @2xl) and horizontal Resizable split.
  useEffect(() => {
    if (bodyEl === null) return;
    const sync = (): void => {
      const width = Math.round(bodyEl.getBoundingClientRect().width);
      setBodyWidth((prev) => (prev === width ? prev : width));
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(bodyEl);
    return () => observer.disconnect();
  }, [bodyEl]);

  const wideSplit = bodyWidth >= 672;
  const maxFileListWidth = maxFileListWidthForContainer(bodyWidth);
  const fileListWidth = clampFileListWidth(savedFileListWidth, bodyWidth);

  const reviewGroupRef = useRef<HTMLDivElement | null>(null);
  const reviewGroupHandleRef = useRef<GroupImperativeHandle | null>(null);

  useEffect(() => {
    if (!wideSplit || !sidebarOpen) return;
    if ((reviewGroupRef.current?.getBoundingClientRect().width ?? 0) <= 0) return;
    const layout = reviewGroupHandleRef.current?.getLayout();
    if (layout === undefined || !Object.hasOwn(layout, "outline")) return;
    const panel = fileListPanelRef.current;
    if (panel !== null && Math.round(panel.getSize().inPixels) !== fileListWidth) {
      panel.resize(fileListWidth);
    }
  }, [wideSplit, sidebarOpen, fileListWidth]);

  const handleFileListLayoutChanged = useCallback(
    (_layout: unknown, meta: LayoutChangedMeta) => {
      if (!meta.isUserInteraction || !sidebarOpen) return;
      const pixels = fileListPanelRef.current?.getSize().inPixels;
      if (pixels === undefined) return;
      const next = clampFileListWidth(pixels, bodyWidth);
      if (next !== savedFileListWidth) actions.setFileListWidth(next);
    },
    [sidebarOpen, bodyWidth, savedFileListWidth, actions],
  );

  const outlineHasFolders = useMemo(
    () => activeTurns.some((turn) => hasNestedFolders(turn.files, (file) => file.display)),
    [activeTurns],
  );
  const allCollapsed = useMemo(() => areAllFilesCollapsed(entries, collapsedKeys), [entries, collapsedKeys]);
  const totalSessionFiles = useMemo(
    () => sessionTurns.reduce((sum, item) => sum + item.files.length, 0),
    [sessionTurns],
  );
  const turnOptions = useMemo(
    () =>
      sessionTurns.map((item, idx) => (
        <SelectItem key={item.turnId} value={item.turnId}>
          {t("changes.review.turnLabel", { index: idx + 1 })} (
          {t("changes.review.filesCount", { count: item.files.length })})
        </SelectItem>
      )),
    [sessionTurns, t],
  );
  const fileOutlineNav = (
    <ReviewOutline
      id={fileListId}
      entries={entries}
      tree={outlineHasFolders && fileListView === "tree"}
      all={scope === "all"}
      activeKey={effectiveActiveFileKey}
      comments={commentsByFileKey}
      t={t}
      onSelect={jumpToFile}
    />
  );

  if (entries.length === 0) {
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

  const actionDisabled = !connected || sessionRunning || busyActionKey !== null;
  const selectValue: ReviewTurnSelection = scope === "all" ? ALL_TURNS_VALUE : (singleTurn?.turnId ?? ALL_TURNS_VALUE);
  const activeTurnIndex = (entries[0]?.turnIndex ?? 0) - 1;
  const selectDisplayLabel =
    scope === "all"
      ? `${t("changes.review.allTurns")} (${t("changes.review.filesCount", { count: totalSessionFiles })})`
      : `${t("changes.review.turnLabel", { index: activeTurnIndex + 1 })} (${t("changes.review.filesCount", { count: singleTurn?.files.length ?? entries.length })})`;

  return (
    <div data-slot="changes-review-tab" className="@container flex size-full min-h-0 flex-col bg-background">
      {/* Top toolbar */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-2.5 py-2">
        {sessionTurns.length > 1 ? (
          <Select<ReviewTurnSelection>
            value={selectValue}
            onValueChange={(next) => {
              if (next !== null) {
                setSelectedTurnId(next);
                setActiveFileKey(null);
                setSelectedLine(null);
                setDraftComment(null);
                scrollRoot?.scrollTo({ top: 0 });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="h-7 w-auto min-w-28 text-xs"
              aria-label={t("changes.review.turnSelectLabel")}
            >
              <SelectValue>{selectDisplayLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent align="start" aria-label={t("changes.review.turnSelectLabel")}>
              <SelectItem value={ALL_TURNS_VALUE}>
                {t("changes.review.allTurns")} ({t("changes.review.filesCount", { count: totalSessionFiles })})
              </SelectItem>
              {turnOptions}
            </SelectContent>
          </Select>
        ) : (
          <span className="px-1 text-xs font-medium text-muted-foreground">
            {t("changes.review.filesCount", { count: entries.length })}
          </span>
        )}

        {sessionDrafts.length ? (
          <Select<string>
            value={null}
            onValueChange={(key) => {
              const saved = key ? draftMap.get(key) : undefined;
              if (!saved) return;
              const entry = buildReviewEntries(sessionTurns, saved.turnId).entries.find(
                (e) => e.turn.turnId === saved.turnId && e.file.path === saved.path,
              );
              if (!entry) return;
              setSelectedTurnId(saved.turnId);
              activateTargetKey(entry.key);
              handleStartComment(entry, saved, key ?? undefined);
            }}
          >
            <SelectTrigger
              size="sm"
              className="h-7 w-auto text-xs"
              aria-label={t("changes.review.drafts", { count: sessionDrafts.length })}
            >
              <SelectValue>{t("changes.review.drafts", { count: sessionDrafts.length })}</SelectValue>
            </SelectTrigger>
            <SelectContent align="start">
              {sessionDrafts.map(([key, draft]) => (
                <SelectItem key={key} value={key}>
                  {t("changes.review.turnLabel", {
                    index: sessionTurns.findIndex((item) => item.turnId === draft.turnId) + 1,
                  })}{" "}
                  · {formatLineRangeLabel(draft.display, draft.startLine, draft.endLine)} ·{" "}
                  {t(draft.side === "old" ? "changes.review.sideOld" : "changes.review.sideNew")}
                  <span className="max-w-56 truncate text-muted-foreground">
                    {draft.text
                      .trim()
                      .slice(0, 128)
                      .replace(/[\uD800-\uDBFF]$/, "")}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}

        <span className="inline-flex items-center gap-1 font-mono text-xs tabular-nums">
          {totalAdditions > 0 ? <span className="text-success">+{totalAdditions}</span> : null}
          {totalDeletions > 0 ? <span className="text-destructive">−{totalDeletions}</span> : null}
        </span>

        <div className="ms-auto flex flex-wrap items-center gap-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <Toggle
                  size="sm"
                  className="size-7 min-w-7 px-0"
                  aria-label={sidebarOpen ? t("changes.review.hideFileList") : t("changes.review.showFileList")}
                  pressed={sidebarOpen}
                  onPressedChange={setSidebarOpen}
                />
              }
            >
              {fileListSide === "right" ? <PanelRight className="size-3.5" /> : <PanelLeft className="size-3.5" />}
            </TooltipTrigger>
            <TooltipContent>
              {sidebarOpen ? t("changes.review.hideFileList") : t("changes.review.showFileList")}
            </TooltipContent>
          </Tooltip>

          {sidebarOpen && outlineHasFolders ? (
            <IconActionButton
              tooltip={fileListView === "tree" ? t("changes.review.viewFlat") : t("changes.review.viewTree")}
              className="size-7"
              onClick={() => setFileListView((prev) => (prev === "tree" ? "flat" : "tree"))}
            >
              {fileListView === "tree" ? <List className="size-3.5" /> : <FolderTree className="size-3.5" />}
            </IconActionButton>
          ) : null}

          {sidebarOpen ? (
            <IconActionButton
              tooltip={
                fileListSide === "left" ? t("changes.review.moveFileListRight") : t("changes.review.moveFileListLeft")
              }
              className="hidden size-7 @2xl:inline-flex"
              onClick={() => actions.setFileListSide(fileListSide === "left" ? "right" : "left")}
            >
              <ArrowLeftRight className="size-3.5" />
            </IconActionButton>
          ) : null}

          {entries.length > 1 ? (
            <IconActionButton
              tooltip={allCollapsed ? t("changes.review.expandAll") : t("changes.review.collapseAll")}
              className="size-7"
              onClick={() => setCollapsedKeys((prev) => toggleCollapseAll(entries, prev))}
            >
              {allCollapsed ? <ChevronsUpDown className="size-3.5" /> : <ChevronsDownUp className="size-3.5" />}
            </IconActionButton>
          ) : null}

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
                <Toggle
                  size="sm"
                  className="size-7 min-w-7 px-0"
                  aria-label={t("changes.review.wrap")}
                  pressed={wrap}
                  onPressedChange={setWrap}
                />
              }
            >
              <WrapText className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent>{t("changes.review.wrap")}</TooltipContent>
          </Tooltip>

          {scope === "single" && singleTurn !== null && canBulkUndo(singleTurn)
            ? withDisabledTooltip(
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="text-xs"
                  disabled={actionDisabled}
                  focusableWhenDisabled={actionDisabled && disabledReason !== null}
                  onClick={() => void runAction(singleTurn, "undo")}
                >
                  {busyActionKey === formatBusyActionKey(singleTurn.turnId, "undo") ? (
                    <Spinner className="size-3" />
                  ) : (
                    <Undo2 className="size-3.5" />
                  )}
                  <span>{t("changes.review.undoTurn")}</span>
                </Button>,
                actionDisabled,
                disabledReason,
              )
            : null}

          {scope === "single" && singleTurn !== null && singleTurn.canRedo
            ? withDisabledTooltip(
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="text-xs"
                  disabled={actionDisabled}
                  focusableWhenDisabled={actionDisabled && disabledReason !== null}
                  onClick={() => void runAction(singleTurn, "redo")}
                >
                  {busyActionKey === formatBusyActionKey(singleTurn.turnId, "redo") ? (
                    <Spinner className="size-3" />
                  ) : (
                    <Redo2 className="size-3.5" />
                  )}
                  <span>{t("changes.review.redoTurn")}</span>
                </Button>,
                actionDisabled,
                disabledReason,
              )
            : null}
        </div>
      </div>

      {/* Pending review comments bar */}
      {sessionComments.length > 0 ? (
        <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs">
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <MessageSquareQuote className="size-3.5 text-foreground" aria-hidden="true" />
            <span>{t("changes.review.pendingComments", { count: sessionComments.length })}</span>
          </div>
          <Button type="button" variant="outline" size="xs" onClick={actions.focusComposer}>
            <Send className="size-3" />
            <span>{t("changes.review.focusComposer")}</span>
          </Button>
        </div>
      ) : null}

      {/* Responsive body: vertical Resizable below 672px, horizontal Resizable (left/right dockable) above 672px */}
      <div ref={setBodyEl} className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <ResizablePanelGroup
          key={wideSplit ? `h-${fileListSide}` : "v"}
          elementRef={reviewGroupRef}
          groupRef={reviewGroupHandleRef}
          orientation={wideSplit ? "horizontal" : "vertical"}
          {...(wideSplit ? { onLayoutChanged: handleFileListLayoutChanged } : {})}
        >
          {sidebarOpen && (!wideSplit || fileListSide === "left") ? (
            <>
              <ResizablePanel
                id="outline"
                panelRef={wideSplit ? fileListPanelRef : undefined}
                defaultSize={wideSplit ? fileListWidth : 144}
                minSize={wideSplit ? FILE_LIST_WIDTH.min : 72}
                maxSize={wideSplit ? maxFileListWidth : "50%"}
                groupResizeBehavior="preserve-pixel-size"
                className="min-h-0 min-w-0 overflow-hidden"
              >
                {fileOutlineNav}
              </ResizablePanel>
              <ResizableHandle
                aria-label={t("changes.review.resizeFileList")}
                aria-controls={fileListId}
                disableDoubleClick={wideSplit}
                onDoubleClick={
                  wideSplit
                    ? () => {
                        const next = clampFileListWidth(FILE_LIST_WIDTH.initial, bodyWidth);
                        fileListPanelRef.current?.resize(next);
                        actions.setFileListWidth(next);
                      }
                    : undefined
                }
              />
            </>
          ) : null}
          <ResizablePanel id="stream" minSize={wideSplit ? 240 : 140} className="min-h-0 min-w-0 overflow-hidden">
            <div
              ref={setScrollRoot}
              data-slot="changes-diff-stream"
              className="size-full overflow-x-hidden overflow-y-auto"
            >
              <div className="relative [overflow-anchor:none]" style={{ height: virtual.getTotalSize() + 26 }}>
                {rows.map((row) => {
                  const index = row.index;
                  const entry = entries[index];
                  if (!entry) return null;
                  const prevEntry = index > 0 ? entries[index - 1] : undefined;
                  const showTurnDivider = scope === "all" && prevEntry?.turn.turnId !== entry.turn.turnId;
                  const diffState = loaded.get(entry.key) ?? IDLE_DIFF_STATE;
                  const fileComments = commentsByFileKey.get(entry.key) ?? EMPTY_COMMENTS;
                  const isDraftTarget = draftComment?.entry.key === entry.key;
                  const fileBusyMode: "undo" | "redo" | null =
                    busyActionKey === formatBusyActionKey(entry.turn.turnId, "undo", [entry.file.path])
                      ? "undo"
                      : busyActionKey === formatBusyActionKey(entry.turn.turnId, "redo", [entry.file.path])
                        ? "redo"
                        : null;

                  return (
                    <div
                      key={row.key}
                      ref={virtual.measureElement}
                      data-index={row.index}
                      className="absolute inset-x-2.5 flex min-w-0 flex-col gap-3 pb-3"
                      style={{ top: row.start + 10 }}
                    >
                      {showTurnDivider ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 first:pt-0">
                          <div className="flex items-center gap-2 text-xs">
                            <span className="font-medium text-foreground">
                              {t("changes.review.turnLabel", { index: entry.turnIndex })}
                            </span>
                            <span className="text-muted-foreground">
                              {t("changes.review.filesCount", { count: entry.turn.files.length })}
                            </span>
                            <span className="inline-flex items-center gap-1 font-mono text-xs tabular-nums">
                              {entry.turn.additions > 0 ? (
                                <span className="text-success">+{entry.turn.additions}</span>
                              ) : null}
                              {entry.turn.deletions > 0 ? (
                                <span className="text-destructive">−{entry.turn.deletions}</span>
                              ) : null}
                            </span>
                          </div>

                          <div className="flex items-center gap-1">
                            {canBulkUndo(entry.turn)
                              ? withDisabledTooltip(
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="xs"
                                    disabled={actionDisabled}
                                    focusableWhenDisabled={actionDisabled && disabledReason !== null}
                                    onClick={() => void runAction(entry.turn, "undo")}
                                  >
                                    {busyActionKey === formatBusyActionKey(entry.turn.turnId, "undo") ? (
                                      <Spinner className="size-3" />
                                    ) : (
                                      <Undo2 className="size-3" />
                                    )}
                                    <span>{t("changes.review.undoTurn")}</span>
                                  </Button>,
                                  actionDisabled,
                                  disabledReason,
                                )
                              : null}
                            {entry.turn.canRedo
                              ? withDisabledTooltip(
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="xs"
                                    disabled={actionDisabled}
                                    focusableWhenDisabled={actionDisabled && disabledReason !== null}
                                    onClick={() => void runAction(entry.turn, "redo")}
                                  >
                                    {busyActionKey === formatBusyActionKey(entry.turn.turnId, "redo") ? (
                                      <Spinner className="size-3" />
                                    ) : (
                                      <Redo2 className="size-3" />
                                    )}
                                    <span>{t("changes.review.redoTurn")}</span>
                                  </Button>,
                                  actionDisabled,
                                  disabledReason,
                                )
                              : null}
                          </div>
                        </div>
                      ) : null}

                      <ReviewFileCard
                        entry={entry}
                        scrollRoot={scrollRoot}
                        scrollOrigin={row.start}
                        diffState={diffState}
                        viewMode={diffMode}
                        wrap={wrap}
                        collapsed={collapsedKeys.has(entry.key)}
                        actionDisabled={actionDisabled}
                        busyMode={fileBusyMode}
                        disabledReason={disabledReason}
                        fileComments={fileComments}
                        selectedRange={selectedLine?.key === entry.key ? selectedLine.range : null}
                        draftComment={isDraftTarget ? draftComment.range : null}
                        commentText={isDraftTarget ? commentText : ""}
                        t={t}
                        onToggleCollapse={handleToggleCollapse}
                        onRetry={handleRetryFile}
                        onUndoFile={handleUndoFile}
                        onRedoFile={handleRedoFile}
                        onOpenInIde={handleOpenInIde}
                        {...(actions.readFileLines !== undefined ? { onReadFileLines: actions.readFileLines } : {})}
                        onSelectRange={handleSelectRange}
                        onStartComment={handleStartComment}
                        onCommentTextChange={setCommentText}
                        onCancelComment={handleCancelComment}
                        onSubmitComment={handleSubmitComment}
                        onRemoveComment={handleRemoveComment}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          </ResizablePanel>
          {sidebarOpen && wideSplit && fileListSide === "right" ? (
            <>
              <ResizableHandle
                aria-label={t("changes.review.resizeFileList")}
                aria-controls={fileListId}
                disableDoubleClick
                onDoubleClick={() => {
                  const next = clampFileListWidth(FILE_LIST_WIDTH.initial, bodyWidth);
                  fileListPanelRef.current?.resize(next);
                  actions.setFileListWidth(next);
                }}
              />
              <ResizablePanel
                id="outline"
                panelRef={fileListPanelRef}
                defaultSize={fileListWidth}
                minSize={FILE_LIST_WIDTH.min}
                maxSize={maxFileListWidth}
                groupResizeBehavior="preserve-pixel-size"
                className="min-h-0 min-w-0 overflow-hidden"
              >
                {fileOutlineNav}
              </ResizablePanel>
            </>
          ) : null}
        </ResizablePanelGroup>
      </div>

      <ConflictDialog
        state={activeConflict?.dialog ?? null}
        busy={busyActionKey !== null}
        t={t}
        onClose={() => setActiveConflict(null)}
        onViewDiff={(filePath) => {
          if (activeConflict !== null) {
            setActiveConflict(null);
            jumpToFile(fileItemKey(activeConflict.turn.turnId, filePath));
          }
        }}
        onForceConfirm={() => {
          if (activeConflict !== null) {
            void runAction(activeConflict.turn, activeConflict.dialog.mode, activeConflict.dialog.paths, true);
          }
        }}
      />
    </div>
  );
}
