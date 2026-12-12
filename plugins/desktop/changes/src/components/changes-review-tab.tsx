// Workbench panel tab (`changes.review`): PR-style continuous all-files diff review, sidebar jump outline, inline comments, and undo/redo.

import type { SessionId, TurnId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type { CurrentState } from "@sokami/desktop-sessions";
import type { TurnChanges } from "@sokami/host-changes/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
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
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Toggle } from "@sokami/ui-desktop/components/toggle";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import type { DiffLineSelection, DiffViewMode } from "@sokami/ui-desktop/composed/diff-view";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { preferredScrollBehavior } from "@sokami/ui-desktop/lib/motion";
import { cn } from "@sokami/ui-desktop/lib/utils";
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
import { Fragment, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReviewTabActions } from "../entries.ts";
import { buildFileTree, hasNestedFolders } from "../file-tree.ts";
import {
  ALL_TURNS_VALUE,
  areAllFilesCollapsed,
  buildReviewEntries,
  clampFileListWidth,
  computeInitialEagerKeys,
  FILE_LIST_WIDTH,
  type FileSectionMeasurement,
  fileItemKey,
  formatBusyActionKey,
  hasPrecedingPendingDiff,
  maxFileListWidthForContainer,
  orderEntriesForLoading,
  pickVisibleFileKey,
  type ReviewFileEntry,
  type ReviewTurnSelection,
  splitFilePath,
  toggleCollapseAll,
} from "../review-helpers.ts";
import type { DiffModeSetting, FileListSideSetting } from "../settings.ts";
import { type ChangesStore, canBulkUndo, type InlineReviewComment, turnRevisionKey } from "../store.ts";
import { ChangesFileTree } from "./changes-file-tree.tsx";
import { ConflictDialog, type ConflictDialogState } from "./conflict-dialog.tsx";
import { type DiffLoadState, FileStatusBadge, ReviewFileCard } from "./review-file-card.tsx";

export interface ChangesReviewTabDeps {
  readonly store: ChangesStore;
  readonly currentSource: Source<CurrentState>;
  readonly connectionSource: Source<ConnectionState>;
  readonly diffModeSource: Source<DiffModeSetting | undefined>;
  readonly fileListWidthSource: Source<number | undefined>;
  readonly fileListSideSource: Source<FileListSideSetting | undefined>;
  readonly t: Translate;
  readonly actions: ReviewTabActions;
}

const MAX_CONCURRENT_DIFFS = 4;
const INITIAL_EAGER_FILE_LIMIT = 12;
const IDLE_DIFF_STATE: DiffLoadState = { status: "idle" };
const EMPTY_COMMENTS: readonly InlineReviewComment[] = [];

interface CachedDiffEntry {
  readonly tag: string;
  readonly state: DiffLoadState;
}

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

  const renderOutlineFileLabel = (display: string, reverted: boolean) => {
    const { dir, base } = splitFilePath(display);
    return (
      <span
        className={cn(
          "flex min-w-0 flex-1 items-baseline overflow-hidden font-mono text-xs",
          reverted && "text-muted-foreground line-through opacity-75",
        )}
      >
        {dir !== "" ? <span className="min-w-0 truncate opacity-75">{dir}</span> : null}
        <span className={cn("max-w-full shrink-0 truncate font-medium", !reverted && "text-foreground")}>{base}</span>
      </span>
    );
  };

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
  const [requestedKeys, setRequestedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [diffCache, setDiffCache] = useState<Readonly<Record<string, CachedDiffEntry>>>({});
  const [retryNonces, setRetryNonces] = useState<Readonly<Record<string, number>>>({});
  const [pumpTick, setPumpTick] = useState(0);

  const [selectedLine, setSelectedLine] = useState<{
    readonly key: string;
    readonly range: DiffLineSelection;
  } | null>(null);
  const [draftComment, setDraftComment] = useState<{
    readonly entry: ReviewFileEntry;
    readonly range: DiffLineSelection;
  } | null>(null);
  const [commentText, setCommentText] = useState("");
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

  const sectionNodesRef = useRef<Map<string, HTMLElement>>(new Map());
  const outlineNodesRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const inFlightRef = useRef<Map<string, string>>(new Map());
  const sessionGenRef = useRef(0);
  const scrollSpySuppressUntilRef = useRef(0);
  const scrollAnchorRef = useRef<string | null>(null);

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
    setRequestedKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    setPendingScrollTarget((prev) => ({ key, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  // Invalidate in-flight requests on unmount.
  useEffect(() => {
    return () => {
      sessionGenRef.current += 1;
      inFlightRef.current.clear();
    };
  }, []);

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
    sessionGenRef.current += 1;
    inFlightRef.current.clear();
    scrollAnchorRef.current = null;
    setDiffCache({});
    setRequestedKeys(new Set());
    setCollapsedKeys(new Set());
    setRetryNonces({});
    setSelectedLine(null);
    setDraftComment(null);
    setCommentText("");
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
      scrollAnchorRef.current = null;
      setPendingScrollTarget(null);
      setActiveFileKey(null);
      setSelectedLine(null);
      setDraftComment(null);
      setCommentText("");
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

  // Keep activeFileKey pointing to a valid entry in the current scope.
  const effectiveActiveFileKey = useMemo(() => {
    if (entries.length === 0) return null;
    if (activeFileKey !== null && entries.some((entry) => entry.key === activeFileKey)) {
      return activeFileKey;
    }
    return entries[0]?.key ?? null;
  }, [entries, activeFileKey]);

  const [fileListView, setFileListView] = useState<"tree" | "flat">("tree");

  // Keep the highlighted outline item visible inside the sidebar scroll viewport (also after switching tree/flat view).
  useEffect(() => {
    void fileListView;
    if (!sidebarOpen || effectiveActiveFileKey === null) return;
    const btn = outlineNodesRef.current.get(effectiveActiveFileKey);
    if (btn !== undefined && typeof btn.scrollIntoView === "function") {
      btn.scrollIntoView({ block: "nearest" });
    }
  }, [sidebarOpen, effectiveActiveFileKey, fileListView]);

  // Seed eager loading for the initial visible batch whenever entries or focused target changes.
  useEffect(() => {
    if (entries.length === 0) return;
    const focusKey = pendingScrollTarget?.key ?? effectiveActiveFileKey;
    const eager = computeInitialEagerKeys(entries, focusKey, INITIAL_EAGER_FILE_LIMIT);
    setRequestedKeys((prev) => {
      let changed = false;
      for (const key of eager) {
        if (!prev.has(key)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set(prev);
      for (const key of eager) next.add(key);
      return next;
    });
  }, [entries, effectiveActiveFileKey, pendingScrollTarget]);

  const scrollSectionIntoStream = useCallback(
    (key: string, behavior: ScrollBehavior = preferredScrollBehavior()) => {
      const root = scrollRoot;
      const node = sectionNodesRef.current.get(key);
      if (root === null || node === undefined) return;
      const rootRect = root.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      const targetTop = Math.max(0, root.scrollTop + (nodeRect.top - rootRect.top) - 10);
      root.scrollTo({ top: targetTop, behavior });
    },
    [scrollRoot],
  );

  // Cancel programmatic scroll anchor as soon as the user manually scrolls or interacts with the stream.
  useEffect(() => {
    if (scrollRoot === null) return;
    const cancelAnchor = (): void => {
      scrollAnchorRef.current = null;
    };
    scrollRoot.addEventListener("wheel", cancelAnchor, { passive: true });
    scrollRoot.addEventListener("pointerdown", cancelAnchor, { passive: true });
    scrollRoot.addEventListener("keydown", cancelAnchor);
    return () => {
      scrollRoot.removeEventListener("wheel", cancelAnchor);
      scrollRoot.removeEventListener("pointerdown", cancelAnchor);
      scrollRoot.removeEventListener("keydown", cancelAnchor);
    };
  }, [scrollRoot]);

  // Execute deferred smooth scroll to a deep-linked file section once rendered and visible.
  useEffect(() => {
    if (!active || pendingScrollTarget === null) return;
    if (!entries.some((entry) => entry.key === pendingScrollTarget.key)) return;
    if (scrollRoot === null || !sectionNodesRef.current.has(pendingScrollTarget.key)) return;
    const targetKey = pendingScrollTarget.key;
    setPendingScrollTarget(null);
    scrollAnchorRef.current = targetKey;
    scrollSpySuppressUntilRef.current = performance.now() + 450;
    requestAnimationFrame(() => {
      scrollSectionIntoStream(targetKey, preferredScrollBehavior());
    });
  }, [active, entries, pendingScrollTarget, scrollRoot, scrollSectionIntoStream]);

  // Re-pin programmatic jump target if cards above it expand from loading placeholders into full diffs.
  useEffect(() => {
    const anchorKey = scrollAnchorRef.current;
    if (!active || anchorKey === null || scrollRoot === null) return;
    if (!entries.some((entry) => entry.key === anchorKey)) {
      scrollAnchorRef.current = null;
      return;
    }
    scrollSpySuppressUntilRef.current = performance.now() + 300;
    requestAnimationFrame(() => {
      if (scrollAnchorRef.current !== anchorKey) return;
      scrollSectionIntoStream(anchorKey, "instant");
    });

    const stillPendingAbove = hasPrecedingPendingDiff(entries, anchorKey, collapsedKeys, (key) => {
      const status = diffCache[key]?.state.status;
      return status === "ready" || status === "error";
    });
    const anchorStatus = diffCache[anchorKey]?.state.status;
    if (!stillPendingAbove && (anchorStatus === "ready" || anchorStatus === "error")) {
      scrollAnchorRef.current = null;
    }
  }, [active, entries, collapsedKeys, diffCache, scrollRoot, scrollSectionIntoStream]);

  // Bounded concurrent diff loader: prioritizes target file, prunes non-visible in-flight slots, and skips while offline/hidden.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pumpTick advances queued files when slots free up.
  useEffect(() => {
    if (!connected || !active || entries.length === 0) return;
    const currentGen = sessionGenRef.current;
    const inFlight = inFlightRef.current;

    const visibleExpandedKeys = new Set<string>();
    for (const entry of entries) {
      if (!collapsedKeys.has(entry.key)) visibleExpandedKeys.add(entry.key);
    }
    for (const key of Array.from(inFlight.keys())) {
      if (!visibleExpandedKeys.has(key)) inFlight.delete(key);
    }

    const priorityKey = scrollAnchorRef.current ?? pendingScrollTarget?.key ?? effectiveActiveFileKey;
    const orderedEntries = orderEntriesForLoading(entries, priorityKey);
    let activeCount = inFlight.size;

    for (const entry of orderedEntries) {
      if (activeCount >= MAX_CONCURRENT_DIFFS) break;
      if (!requestedKeys.has(entry.key) || collapsedKeys.has(entry.key)) continue;

      const rev = changesState.revisions[turnRevisionKey(entry.turn.sessionId, entry.turn.turnId)] ?? 0;
      const retry = retryNonces[entry.key] ?? 0;
      const tag = `${rev}:${retry}`;
      const cached = diffCache[entry.key];

      if (cached !== undefined && cached.tag === tag) continue;
      if (inFlight.get(entry.key) === tag) continue;

      const alreadyTracked = inFlight.has(entry.key);
      inFlight.set(entry.key, tag);
      if (!alreadyTracked) activeCount += 1;

      if (cached === undefined || cached.state.status === "error") {
        setDiffCache((prev) => ({
          ...prev,
          [entry.key]: { tag, state: { status: "loading" } },
        }));
      }

      void actions
        .loadDiff(entry.turn.sessionId, entry.turn.turnId, entry.file.path)
        .then((diff) => {
          if (sessionGenRef.current !== currentGen) return;
          if (inFlightRef.current.get(entry.key) !== tag) return;
          inFlightRef.current.delete(entry.key);
          setDiffCache((prev) => ({
            ...prev,
            [entry.key]: { tag, state: { status: "ready", diff } },
          }));
          setPumpTick((n) => n + 1);
        })
        .catch((error: unknown) => {
          if (sessionGenRef.current !== currentGen) return;
          if (inFlightRef.current.get(entry.key) !== tag) return;
          inFlightRef.current.delete(entry.key);
          const message = error instanceof Error ? error.message : String(error);
          setDiffCache((prev) => ({
            ...prev,
            [entry.key]: { tag, state: { status: "error", message } },
          }));
          setPumpTick((n) => n + 1);
        });
    }
  }, [
    connected,
    active,
    entries,
    requestedKeys,
    collapsedKeys,
    changesState.revisions,
    retryNonces,
    diffCache,
    actions,
    pumpTick,
    pendingScrollTarget,
    effectiveActiveFileKey,
  ]);

  // Synchronize left sidebar highlight as the user scrolls through all files.
  useEffect(() => {
    if (scrollRoot === null || entries.length <= 1) return;
    let rafId = 0;

    const handleScroll = (): void => {
      if (rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (performance.now() < scrollSpySuppressUntilRef.current) return;
        const rootTop = scrollRoot.getBoundingClientRect().top;
        const measurements: FileSectionMeasurement[] = [];
        for (const entry of entries) {
          const node = sectionNodesRef.current.get(entry.key);
          if (node === undefined) continue;
          const rect = node.getBoundingClientRect();
          measurements.push({
            key: entry.key,
            top: rect.top - rootTop,
            bottom: rect.bottom - rootTop,
          });
        }
        const visibleKey = pickVisibleFileKey(measurements);
        if (visibleKey !== null) {
          setActiveFileKey((prev) => (prev === visibleKey ? prev : visibleKey));
        }
      });
    };

    scrollRoot.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      scrollRoot.removeEventListener("scroll", handleScroll);
      if (rafId !== 0) cancelAnimationFrame(rafId);
    };
  }, [scrollRoot, entries]);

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

  const registerSectionRef = useCallback((key: string, node: HTMLElement | null) => {
    if (node === null) sectionNodesRef.current.delete(key);
    else sectionNodesRef.current.set(key, node);
  }, []);

  const handleRequestLoad = useCallback((key: string) => {
    setRequestedKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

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

  const handleRetryFile = useCallback((key: string) => {
    setRetryNonces((prev) => ({ ...prev, [key]: (prev[key] ?? 0) + 1 }));
    setRequestedKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const jumpToFile = useCallback(
    (key: string) => {
      setActiveFileKey(key);
      setCollapsedKeys((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      setRequestedKeys((prev) => {
        if (prev.has(key)) return prev;
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      scrollAnchorRef.current = key;
      scrollSpySuppressUntilRef.current = performance.now() + 450;
      requestAnimationFrame(() => {
        scrollSectionIntoStream(key, preferredScrollBehavior());
      });
    },
    [scrollSectionIntoStream],
  );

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

  const handleStartComment = useCallback((entry: ReviewFileEntry, selection: DiffLineSelection) => {
    setSelectedLine({ key: entry.key, range: selection });
    setDraftComment({ entry, range: selection });
    setCommentText("");
  }, []);

  const handleCancelComment = useCallback(() => {
    setDraftComment(null);
    setCommentText("");
  }, []);

  const handleSubmitComment = useCallback(() => {
    if (draftComment === null) return;
    const trimmed = commentText.trim();
    if (trimmed === "") return;
    const { entry, range } = draftComment;
    actions.addComment({
      sessionId: entry.turn.sessionId,
      turnId: entry.turn.turnId,
      path: entry.file.path,
      display: entry.file.display,
      side: range.side,
      startLine: range.startLine,
      endLine: range.endLine,
      lines: range.lines,
      comment: trimmed,
    });
    setDraftComment(null);
    setCommentText("");
  }, [actions, commentText, draftComment]);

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
  const useTreeOutline = outlineHasFolders && fileListView === "tree";
  const turnTreesById = useMemo(() => {
    if (!useTreeOutline) return null;
    return new Map(activeTurns.map((turn) => [turn.turnId, buildFileTree(turn.files, (file) => file.display)]));
  }, [activeTurns, useTreeOutline]);

  const registerOutlineNode = useCallback((key: string, node: HTMLButtonElement | null) => {
    if (node === null) outlineNodesRef.current.delete(key);
    else outlineNodesRef.current.set(key, node);
  }, []);

  const fileOutlineNav = (
    <ScrollArea className="size-full bg-muted/20">
      <nav id={fileListId} aria-label={t("changes.review.fileListLabel")} className="min-w-0 p-1.5">
        <div className="flex flex-col gap-0.5">
          {activeTurns.map((turn) => {
            const turnIndex = sessionTurns.findIndex((item) => item.turnId === turn.turnId) + 1;
            const turnTreeNodes = turnTreesById?.get(turn.turnId) ?? null;
            return (
              <Fragment key={turn.turnId}>
                {scope === "all" ? (
                  <div className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground first:pt-1">
                    {t("changes.review.turnLabel", { index: turnIndex })}
                  </div>
                ) : null}
                {turnTreeNodes !== null ? (
                  <ChangesFileTree
                    nodes={turnTreeNodes}
                    getKey={(file) => fileItemKey(turn.turnId, file.path)}
                    activeKey={effectiveActiveFileKey}
                    registerFileRef={registerOutlineNode}
                    onSelect={(file) => jumpToFile(fileItemKey(turn.turnId, file.path))}
                    renderFileContent={(file, basename) => {
                      const key = fileItemKey(turn.turnId, file.path);
                      const commentCount = commentsByFileKey.get(key)?.length ?? 0;
                      return (
                        <>
                          <FileStatusBadge status={file.status} />
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <span
                                  className={cn(
                                    "min-w-0 flex-1 truncate font-mono text-xs",
                                    file.state === "reverted" && "line-through opacity-70",
                                  )}
                                />
                              }
                            >
                              {basename}
                            </TooltipTrigger>
                            <TooltipContent className="font-mono">{file.display}</TooltipContent>
                          </Tooltip>
                          {commentCount > 0 ? (
                            <Badge variant="secondary" className="min-w-5 px-1.5 tabular-nums">
                              {commentCount}
                            </Badge>
                          ) : null}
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
                        </>
                      );
                    }}
                  />
                ) : (
                  turn.files.map((file) => {
                    const key = fileItemKey(turn.turnId, file.path);
                    const isActive = key === effectiveActiveFileKey;
                    const commentCount = commentsByFileKey.get(key)?.length ?? 0;
                    return (
                      <Button
                        key={key}
                        ref={(node) => registerOutlineNode(key, node)}
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-current={isActive ? "true" : undefined}
                        className={cn(
                          "h-7 w-full justify-start gap-1.5 rounded-xl px-2 text-left text-xs font-normal",
                          isActive
                            ? "bg-accent font-medium text-accent-foreground hover:bg-accent"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground",
                        )}
                        onClick={() => jumpToFile(key)}
                      >
                        <FileStatusBadge status={file.status} />
                        <Tooltip>
                          <TooltipTrigger render={renderOutlineFileLabel(file.display, file.state === "reverted")} />
                          <TooltipContent className="font-mono">{file.display}</TooltipContent>
                        </Tooltip>
                        {commentCount > 0 ? (
                          <Badge variant="secondary" className="min-w-5 px-1.5 tabular-nums">
                            {commentCount}
                          </Badge>
                        ) : null}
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
                    );
                  })
                )}
              </Fragment>
            );
          })}
        </div>
      </nav>
    </ScrollArea>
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
  const allCollapsed = areAllFilesCollapsed(entries, collapsedKeys);
  const totalSessionFiles = sessionTurns.reduce((sum, item) => sum + item.files.length, 0);
  const selectValue: ReviewTurnSelection = scope === "all" ? ALL_TURNS_VALUE : (singleTurn?.turnId ?? ALL_TURNS_VALUE);
  const activeTurnIndex =
    singleTurn === null ? -1 : sessionTurns.findIndex((item) => item.turnId === singleTurn.turnId);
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
                scrollAnchorRef.current = null;
                setSelectedTurnId(next);
                setActiveFileKey(null);
                setSelectedLine(null);
                setDraftComment(null);
                setCommentText("");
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
            {t("changes.review.filesCount", { count: entries.length })}
          </span>
        )}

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
              <div className="flex flex-col gap-3 px-2.5 pt-2.5 pb-4">
                {entries.map((entry, index) => {
                  const prevEntry = index > 0 ? entries[index - 1] : undefined;
                  const showTurnDivider = scope === "all" && prevEntry?.turn.turnId !== entry.turn.turnId;
                  const diffState = diffCache[entry.key]?.state ?? IDLE_DIFF_STATE;
                  const fileComments = commentsByFileKey.get(entry.key) ?? EMPTY_COMMENTS;
                  const isDraftTarget = draftComment?.entry.key === entry.key;
                  const fileBusyMode: "undo" | "redo" | null =
                    busyActionKey === formatBusyActionKey(entry.turn.turnId, "undo", [entry.file.path])
                      ? "undo"
                      : busyActionKey === formatBusyActionKey(entry.turn.turnId, "redo", [entry.file.path])
                        ? "redo"
                        : null;

                  return (
                    <Fragment key={entry.key}>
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
                        diffState={diffState}
                        viewMode={diffMode}
                        wrap={wrap}
                        collapsed={collapsedKeys.has(entry.key)}
                        actionDisabled={actionDisabled}
                        busyMode={fileBusyMode}
                        disabledReason={disabledReason}
                        scrollRoot={scrollRoot}
                        fileComments={fileComments}
                        selectedRange={selectedLine?.key === entry.key ? selectedLine.range : null}
                        draftComment={isDraftTarget ? draftComment.range : null}
                        commentText={isDraftTarget ? commentText : ""}
                        t={t}
                        registerRef={registerSectionRef}
                        onToggleCollapse={handleToggleCollapse}
                        onRequestLoad={handleRequestLoad}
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
                    </Fragment>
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
