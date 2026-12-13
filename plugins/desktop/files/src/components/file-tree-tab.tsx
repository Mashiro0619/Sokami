// Project file tree panel tab (`files.tree`): lazy directory expansion, shallow watch, ripgrep search, context menu, and diagnostic badges.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type {
  DirectoryCursor,
  WorkspaceFindFilesResult,
  WorkspaceListResult,
  WorkspaceWatchResult,
} from "@sokami/host-workspace/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@sokami/ui-desktop/components/context-menu";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Toggle } from "@sokami/ui-desktop/components/toggle";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useVirtualRows } from "@sokami/ui-desktop/hooks/use-virtual-rows";
import { shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  MessageSquareQuote,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createDirectoryReads } from "../directory-watches.ts";
import { aggregateDiagnosticBadges, type DiagnosticCounts, type FilesStore } from "../store.ts";
import { type DirCacheEntry, flattenTree, nextTreeFocus, type TreeRow, visibleDirectories } from "../tree-rows.ts";
import { workspaceScopeKey } from "../types.ts";

const SEARCH_PENDING: WorkspaceFindFilesResult & { status: "loading" } = {
  status: "loading",
  files: [],
  truncated: false,
};

function HighlightedText({ text, query }: { readonly text: string; readonly query: string }) {
  const q = query.trim().toLowerCase();
  if (q === "") return text;
  const idx = text.toLowerCase().indexOf(q);
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded-xs bg-warning/25 px-0.5 text-foreground">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

/** Shows a tooltip only when the row label is truncated or nested (`relPath !== name`). */
function FileNameLabel({ name, relPath }: { readonly name: string; readonly relPath: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <Tooltip
      open={open}
      onOpenChange={(next) => {
        const el = ref.current;
        const truncated = el !== null && el.scrollWidth > el.clientWidth;
        setOpen(next && (truncated || relPath !== name));
      }}
    >
      <TooltipTrigger render={<span ref={ref} className="min-w-0 flex-1 truncate font-mono text-xs" />}>
        {name}
      </TooltipTrigger>
      <TooltipContent className="font-mono">{relPath}</TooltipContent>
    </Tooltip>
  );
}

export interface FileTreeTabDeps {
  readonly store: FilesStore;
  readonly connectionSource: Source<ConnectionState>;
  readonly t: Translate;
  listDir(
    projectId: ProjectId | null,
    relPath: string,
    showHidden: boolean,
    sessionId?: SessionId,
    cursor?: DirectoryCursor,
  ): Promise<WorkspaceListResult>;
  findFiles(
    projectId: ProjectId | null,
    query: string,
    sessionId: SessionId | undefined,
    options: { preview: boolean; refresh: boolean },
    signal: AbortSignal,
  ): Promise<WorkspaceFindFilesResult>;
  watchDirs(
    projectId: ProjectId | null,
    relPaths: string[],
    sessionId: SessionId | undefined,
    report: (missed: number, versions: WorkspaceWatchResult["versions"]) => void,
  ): () => void;
  openFile(projectId: ProjectId | null, relPath: string, sessionId?: SessionId): void;
  quotePath(relPath: string): void;
  openInIde(absPath: string): void;
  revealInExplorer(absPath: string): void;
  copyPath(relPath: string): void;
}

const CODE_EXTS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "css",
  "scss",
  "html",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "c",
  "cpp",
  "h",
  "cs",
  "sh",
  "ps1",
  "sql",
  "toml",
  "yaml",
  "yml",
]);

function isCodeFile(name: string): boolean {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  return CODE_EXTS.has(name.slice(dot + 1).toLowerCase());
}

function DiagnosticCountPill({ counts }: { readonly counts: DiagnosticCounts | undefined }) {
  if (counts === undefined || (counts.errors === 0 && counts.warnings === 0)) return null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {counts.errors > 0 ? (
        <Badge variant="destructive" className="px-1.5 font-mono tabular-nums">
          {counts.errors > 99 ? "99+" : counts.errors}
        </Badge>
      ) : null}
      {counts.warnings > 0 ? (
        <Badge variant="warning" className="px-1.5 font-mono tabular-nums">
          {counts.warnings > 99 ? "99+" : counts.warnings}
        </Badge>
      ) : null}
    </span>
  );
}

export function FileTreeTab({
  scope,
  active,
  useSource,
  deps,
}: PanelTabComponentProps & { readonly deps: FileTreeTabDeps }) {
  const { store, connectionSource, t } = deps;
  const state = useSource(store);
  const connection = useSource(connectionSource);
  const connected = connection.state === "connected";
  const projectId = scope.projectId;
  const isolatedSessionId: SessionId | undefined =
    scope.sessionId !== null &&
    (projectId === null || (scope.workspacePath !== null && scope.workspacePath !== scope.projectPath))
      ? scope.sessionId
      : undefined;
  const hasWorkspace = projectId !== null || isolatedSessionId !== undefined;
  const wsKey = hasWorkspace ? workspaceScopeKey(projectId, isolatedSessionId) : null;

  const [showHidden, setShowHidden] = useState(false);
  const [query, setQuery] = useState("");
  const [activeSearchIdx, setActiveSearchIdx] = useState(0);
  const searchListId = useId();
  const [dirCache, setDirCache] = useState<Readonly<Record<string, DirCacheEntry>>>({});
  const [manualRefresh, setManualRefresh] = useState(0);
  const treeRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const lastSearchRefresh = useRef(0);
  const [missedWatches, setMissedWatches] = useState(0);
  const activeWsKeyRef = useRef<string | null>(wsKey);
  activeWsKeyRef.current = wsKey;
  const [reads] = useState(createDirectoryReads);
  const loadedDirRevsRef = useRef<Map<string, number>>(new Map());
  const pendingFocus = useRef<string | null>(null);
  const lastReloadBasisRef = useRef<{
    connection: ConnectionState;
    wsKey: string | null;
    workspacePath: string | null;
    showHidden: boolean;
    manualRefresh: number;
  } | null>(null);

  const expandedDirs = useMemo(
    () => (wsKey === null ? [] : (state.expandedByProject[wsKey] ?? [])),
    [wsKey, state.expandedByProject],
  );
  const visibleDirs = useMemo(() => visibleDirectories(expandedDirs), [expandedDirs]);
  const expandedSet = useMemo(() => new Set(visibleDirs), [visibleDirs]);
  const treeRevision = wsKey === null ? 0 : (state.treeRevisionByProject[wsKey] ?? 0);
  const dirRevisions = useMemo(
    () => (wsKey === null ? {} : (state.dirRevisionByProject[wsKey] ?? {})),
    [wsKey, state.dirRevisionByProject],
  );
  const diagnosticBadges = useMemo(
    () =>
      aggregateDiagnosticBadges(projectId === null ? undefined : state.diagnosticsByProject[projectId], {
        root: scope.workspacePath ?? scope.projectPath,
        isolated: isolatedSessionId !== undefined,
      }),
    [projectId, state.diagnosticsByProject, scope.workspacePath, scope.projectPath, isolatedSessionId],
  );

  // Focus search box when `files.quickOpen` (`Ctrl+P`) fires.
  useEffect(() => {
    const nonce = state.searchFocusNonce;
    if (!active || !nonce) return;
    // A kept-mounted Sheet restores its focus trap in a microtask when it opens.
    // Let that run before selecting the search field, without waiting for the transition.
    const frame = requestAnimationFrame(() => {
      const input = searchInputRef.current;
      if (input && !input.closest("[inert]")) {
        input.focus({ preventScroll: true });
        input.select();
      }
      store.actions.completeSearchFocus(nonce);
    });
    return () => cancelAnimationFrame(frame);
  }, [active, state.searchFocusNonce, store]);

  const loadDirectory = useCallback(
    function load(
      pid: ProjectId | null,
      sid: SessionId | undefined,
      relPath: string,
      hidden: boolean,
      cursor?: DirectoryCursor,
    ): void {
      const targetKey = workspaceScopeKey(pid, sid);
      // The scroll effect can still see the previous page in the render that starts a refresh.
      if (cursor && reads.pending(relPath)) return;
      const finish = reads.start(relPath);
      setDirCache((prev) => ({
        ...prev,
        [relPath]: { ...prev[relPath], status: "loading", entries: prev[relPath]?.entries ?? [] },
      }));
      void deps
        .listDir(pid, relPath, hidden, sid, cursor)
        .then((res) => {
          if (activeWsKeyRef.current !== targetKey) return;
          const status = finish(res.directoryVersion);
          if (status === "stale") return;
          if (status === "retry") return load(pid, sid, relPath, hidden);
          if (
            cursor &&
            res.entries[0] &&
            document.activeElement instanceof HTMLElement &&
            document.activeElement.dataset.pageParent === relPath &&
            treeRef.current?.contains(document.activeElement)
          ) {
            pendingFocus.current = res.entries[0].relPath;
            setFocusKey(res.entries[0].relPath);
          }
          setDirCache((prev) => ({
            ...prev,
            [relPath]: {
              status: "ready",
              entries: res.offset === 0 ? res.entries : [...(prev[relPath]?.entries ?? []), ...res.entries],
              total: res.total,
              next: res.next,
            },
          }));
        })
        .catch((error: unknown) => {
          if (activeWsKeyRef.current !== targetKey) return;
          const status = finish(null);
          if (status === "stale") return;
          if (status === "retry") return load(pid, sid, relPath, hidden);
          const message = error instanceof Error ? error.message : String(error);
          setDirCache((prev) => ({
            ...prev,
            [relPath]: {
              status: "error",
              entries: cursor ? (prev[relPath]?.entries ?? []) : [],
              error: message,
              next: cursor ?? null,
            },
          }));
        });
    },
    [deps, reads],
  );

  // Reset directory cache and revision tracking when switching projects/worktrees/standalone sessions or relocating.
  // biome-ignore lint/correctness/useExhaustiveDependencies: explicit reset on workspace switch or relocation.
  useEffect(() => {
    reads.clear();
    loadedDirRevsRef.current.clear();
    lastReloadBasisRef.current = null;
    setDirCache({});
    setQuery("");
  }, [wsKey, scope.workspacePath, reads]);

  // A new handshake publishes a new snapshot even when React batches the disconnect and reconnect.
  useEffect(() => {
    if (active && connection.state === "connected") return;
    reads.clear();
    loadedDirRevsRef.current.clear();
    lastReloadBasisRef.current = null;
  }, [active, connection, reads]);

  // Incrementally load only newly expanded directories or directories whose `workspace/changed` revision bumped.
  useEffect(() => {
    if (wsKey === null || !active || connection.state !== "connected") return;
    const prevBasis = lastReloadBasisRef.current;
    const fullReload =
      prevBasis === null ||
      prevBasis.connection !== connection ||
      prevBasis.wsKey !== wsKey ||
      prevBasis.workspacePath !== scope.workspacePath ||
      prevBasis.showHidden !== showHidden ||
      prevBasis.manualRefresh !== manualRefresh;
    if (fullReload) {
      reads.clear();
      loadedDirRevsRef.current.clear();
      lastReloadBasisRef.current = { wsKey, workspacePath: scope.workspacePath, showHidden, manualRefresh, connection };
    }
    const targets = new Set(["", ...visibleDirs]);
    for (const rel of loadedDirRevsRef.current.keys()) {
      if (targets.has(rel)) continue;
      loadedDirRevsRef.current.delete(rel);
      reads.forget(rel);
    }
    for (const rel of targets) {
      const rev = dirRevisions[rel] ?? 0;
      const lastLoadedRev = loadedDirRevsRef.current.get(rel);
      if (fullReload || lastLoadedRev === undefined || lastLoadedRev !== rev) {
        loadedDirRevsRef.current.set(rel, rev);
        loadDirectory(projectId, isolatedSessionId, rel, showHidden);
      }
    }
  }, [
    wsKey,
    scope.workspacePath,
    projectId,
    isolatedSessionId,
    connection,
    active,
    reads,
    showHidden,
    visibleDirs,
    dirRevisions,
    manualRefresh,
    loadDirectory,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: rebind on relocation and manual retry.
  useEffect(() => {
    if (wsKey === null || connection.state !== "connected" || !active) return;
    const paths = ["", ...visibleDirs];
    return deps.watchDirs(projectId, paths, isolatedSessionId, (missed, versions) => {
      setMissedWatches(missed);
      for (const path of paths) {
        if (!Object.hasOwn(versions, path)) continue;
        if (reads.needsRefresh(path, versions[path] ?? null))
          loadDirectory(projectId, isolatedSessionId, path, showHidden);
      }
    });
  }, [
    wsKey,
    scope.workspacePath,
    projectId,
    isolatedSessionId,
    connection,
    active,
    visibleDirs,
    deps,
    manualRefresh,
    reads,
    loadDirectory,
    showHidden,
  ]);

  const searching = query.trim() !== "";
  const request = useMemo(
    () => ({
      wsKey,
      root: scope.workspacePath,
      projectId,
      sessionId: isolatedSessionId,
      active,
      connected: connection.state === "connected",
      query: query.trim(),
      treeRevision,
      manualRefresh,
    }),
    [wsKey, scope.workspacePath, projectId, isolatedSessionId, active, connection, query, treeRevision, manualRefresh],
  );
  const [reply, setReply] = useState<
    (WorkspaceFindFilesResult & { request: typeof request; status: "ready" | "error"; error?: string }) | null
  >(null);
  const searchResults = reply?.request === request ? reply : SEARCH_PENDING;

  useEffect(() => {
    if (!request.wsKey || !request.active || !request.connected || !request.query) return;
    const controller = new AbortController();
    const { signal } = controller;
    const fetch = async (preview: boolean): Promise<void> => {
      const refresh = lastSearchRefresh.current !== request.manualRefresh;
      lastSearchRefresh.current = request.manualRefresh;
      const result = await deps.findFiles(
        request.projectId,
        request.query,
        request.sessionId,
        { preview, refresh },
        signal,
      );
      if (signal.aborted) return;
      setReply({ request, status: "ready", ...result });
      if (result.partial === "indexing" && preview) await fetch(false);
    };
    const timer = setTimeout(() => {
      void fetch(true).catch((error: unknown) => {
        if (!signal.aborted)
          setReply({
            request,
            status: "error",
            files: [],
            truncated: false,
            error: error instanceof Error ? error.message : String(error),
          });
      });
    }, 18);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request, deps]);
  const tree = useMemo(() => flattenTree(dirCache, expandedSet), [dirCache, expandedSet]);
  const [focusKey, setFocusKey] = useState("");
  const focusIndex = tree.focusable[tree.byKey.get(focusKey) ?? 0] ?? -1;
  const getScrollElement = useCallback(
    () => treeRef.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null,
    [],
  );
  const getRowKey = useCallback((index: number) => tree.rows[index]?.key ?? String(index), [tree.rows]);
  const virtual = useVirtualRows({
    count: tree.rows.length,
    getScrollElement,
    getKey: getRowKey,
    rowHeight: 26,
    pinnedIndex: focusIndex,
    enabled: active && !searching && wsKey !== null,
  });
  const items = virtual.getVirtualItems();
  const lastVisible = virtual.range?.endIndex;
  useEffect(() => {
    if (!active || !connected || searching || lastVisible === undefined) return;
    // A keyboard user can explicitly activate the paging row. Scrolling loads the page on approach.
    for (let index = Math.max(0, lastVisible - 1); index <= lastVisible + 4; index++) {
      const row = tree.rows[index];
      if (!row || row.entry || focusKey === row.key) continue;
      const cache = dirCache[row.parent];
      if (cache?.status === "ready" && cache.next) {
        loadDirectory(projectId, isolatedSessionId, row.parent, showHidden, cache.next);
      }
    }
  }, [
    active,
    connected,
    searching,
    lastVisible,
    tree.rows,
    dirCache,
    focusKey,
    projectId,
    isolatedSessionId,
    showHidden,
    loadDirectory,
  ]);
  useEffect(() => {
    if (
      pendingFocus.current === null ||
      tree.rows[focusIndex]?.key !== pendingFocus.current ||
      !items.some((item) => item.index === focusIndex)
    )
      return;
    const target = treeRef.current?.querySelector<HTMLElement>(`[data-index="${focusIndex}"] [role="treeitem"]`);
    if (target) {
      pendingFocus.current = null;
      target.focus({ preventScroll: true });
    }
  }, [items, focusIndex, tree.rows]);

  const handleTreeKeyDown = (event: KeyboardEvent<HTMLButtonElement>, row: TreeRow) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    if (
      wsKey !== null &&
      row.entry?.kind === "dir" &&
      ((event.key === "ArrowRight" && !expandedSet.has(row.key)) ||
        (event.key === "ArrowLeft" && expandedSet.has(row.key)))
    ) {
      store.actions.toggleDir(wsKey, row.key);
      return;
    }
    const next = nextTreeFocus(tree, row.key, event.key);
    if (next === undefined || next === focusIndex) return;
    const key = tree.rows[next]?.key;
    if (!key) return;
    pendingFocus.current = key;
    setFocusKey(key);
    virtual.scrollToIndex(next, { align: "auto" });
  };
  const activeSearchIndex =
    searching && searchResults.status === "ready" && searchResults.files.length > 0
      ? Math.min(activeSearchIdx, searchResults.files.length - 1)
      : -1;
  const activeSearchOption = activeSearchIndex >= 0 ? searchResults.files[activeSearchIndex] : undefined;
  const activeSearchOptionId = activeSearchIndex >= 0 ? `${searchListId}-opt-${activeSearchIndex}` : undefined;

  // Reset highlighted search match whenever query or result list changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset cursor on query or result replacement.
  useEffect(() => {
    setActiveSearchIdx(0);
  }, [query, searchResults.files]);

  // Keep keyboard-selected search match scrolled into view.
  useEffect(() => {
    if (activeSearchOptionId === undefined) return;
    document.getElementById(activeSearchOptionId)?.scrollIntoView({ block: "nearest" });
  }, [activeSearchOptionId]);

  if (wsKey === null) {
    return (
      <div className="flex size-full items-center justify-center p-6">
        <Empty>
          <EmptyMedia variant="icon">
            <FolderTree className="size-4" />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{t("files.tree.emptyNoProjectTitle")}</EmptyTitle>
            <EmptyDescription>{t("files.tree.emptyNoProjectDesc")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const renderRow = (row: TreeRow, index: number) => {
    const { entry, depth, parent } = row;
    const visualDepth = Math.min(depth, 10);
    const tabIndex = index === focusIndex ? 0 : -1;
    const onFocus = () => setFocusKey(row.key);
    if (!entry) {
      const cache = dirCache[parent];
      const retry = cache?.status === "error";
      const more = cache?.next;
      return (
        <div
          className="flex min-h-6 items-center gap-1.5 text-xs text-muted-foreground"
          style={{ paddingLeft: visualDepth * 14 + 12 }}
        >
          {retry && (
            <RowError className="mt-0 min-w-0 flex-1">
              {t("files.tree.loadFailed")} {cache.error}
            </RowError>
          )}
          {more || retry ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              role="treeitem"
              tabIndex={tabIndex}
              data-page-parent={parent}
              aria-level={depth + 1}
              onFocus={onFocus}
              onKeyDown={(event) => handleTreeKeyDown(event, row)}
              aria-disabled={cache?.status === "loading"}
              onClick={() => {
                if (cache?.status !== "loading")
                  loadDirectory(projectId, isolatedSessionId, parent, showHidden, more ?? undefined);
              }}
            >
              {cache?.status === "loading"
                ? t("files.tree.loading")
                : retry
                  ? t("files.tree.retry")
                  : t("files.tree.more", { count: cache?.entries.length ?? 0, total: cache?.total ?? 0 })}
            </Button>
          ) : cache?.status === "ready" ? (
            t("files.tree.emptyDir")
          ) : (
            <>
              <Spinner className="size-3" />
              {t("files.tree.loading")}
            </>
          )}
        </div>
      );
    }
    const isDir = entry.kind === "dir";
    const isExpanded = isDir && expandedSet.has(entry.relPath);
    const badge = diagnosticBadges.get(entry.relPath);

    return (
      <div key={entry.relPath} role="none">
        <ContextMenu>
          <ContextMenuTrigger
            render={
              <button
                type="button"
                role="treeitem"
                aria-level={depth + 1}
                data-slot="file-tree-row"
                data-entry-kind={entry.kind}
                data-rel-path={entry.relPath}
                aria-expanded={isDir ? isExpanded : undefined}
                className={cn(
                  "group flex min-h-6 w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-xs transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  entry.dimmed === true && "text-muted-foreground",
                )}
                style={{ paddingLeft: `${visualDepth * 14 + 8}px` }}
                onFocus={onFocus}
                tabIndex={tabIndex}
                onKeyDown={(event) => handleTreeKeyDown(event, row)}
                onClick={() => {
                  if (isDir) {
                    store.actions.toggleDir(wsKey, entry.relPath);
                  } else {
                    deps.openFile(projectId, entry.relPath, isolatedSessionId);
                  }
                }}
              />
            }
          >
            {isDir ? (
              <>
                {isExpanded ? (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                )}
                {isExpanded ? (
                  <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                ) : (
                  <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                )}
              </>
            ) : (
              <>
                <span className="w-3.5 shrink-0" aria-hidden="true" />
                {isCodeFile(entry.name) ? (
                  <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                ) : (
                  <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                )}
              </>
            )}
            <FileNameLabel name={entry.name} relPath={entry.relPath} />
            <DiagnosticCountPill counts={badge} />
          </ContextMenuTrigger>

          <ContextMenuContent className="w-52">
            {!isDir ? (
              <ContextMenuItem onClick={() => deps.openFile(projectId, entry.relPath, isolatedSessionId)}>
                <FileText className="size-3.5 text-muted-foreground" />
                <span>{t("files.tree.menuOpen")}</span>
              </ContextMenuItem>
            ) : null}
            <ContextMenuItem onClick={() => deps.quotePath(entry.relPath)}>
              <MessageSquareQuote className="size-3.5 text-muted-foreground" />
              <span>{t("files.tree.menuQuotePath")}</span>
            </ContextMenuItem>
            <ContextMenuItem onClick={() => deps.copyPath(entry.relPath)}>
              <Copy className="size-3.5 text-muted-foreground" />
              <span>{t("files.tree.menuCopyRelPath")}</span>
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={() => deps.openInIde(entry.path)}>
              <ExternalLink className="size-3.5 text-muted-foreground" />
              <span>{t("files.tree.menuOpenIde")}</span>
            </ContextMenuItem>
            <ContextMenuItem onClick={() => deps.revealInExplorer(entry.path)}>
              <FolderOpen className="size-3.5 text-muted-foreground" />
              <span>{t("files.tree.menuReveal")}</span>
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </div>
    );
  };

  return (
    <div data-slot="file-tree-tab" className="flex size-full min-h-0 flex-col bg-background">
      {/* Search + action toolbar */}
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <InputGroup className="h-7 min-w-0 flex-1">
          <InputGroupAddon align="inline-start">
            <Search aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            ref={searchInputRef}
            role="combobox"
            aria-expanded={searching && searchResults.files.length > 0}
            aria-controls={searching && searchResults.files.length > 0 ? searchListId : undefined}
            aria-activedescendant={activeSearchOptionId}
            aria-autocomplete="list"
            value={query}
            placeholder={shortcutLabel(t("files.tree.searchPlaceholder"))}
            aria-label={shortcutLabel(t("files.tree.searchPlaceholder"))}
            className="text-xs"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Escape" && query !== "") {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
                return;
              }
              if (!searching || activeSearchIndex < 0) return;
              const count = searchResults.files.length;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveSearchIdx((prev) => (prev + 1) % count);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveSearchIdx((prev) => (prev - 1 + count) % count);
              } else if (event.key === "Home") {
                event.preventDefault();
                setActiveSearchIdx(0);
              } else if (event.key === "End") {
                event.preventDefault();
                setActiveSearchIdx(count - 1);
              } else if (event.key === "Enter" && activeSearchOption !== undefined) {
                event.preventDefault();
                deps.openFile(projectId, activeSearchOption.relPath, isolatedSessionId);
              }
            }}
          />
          {query !== "" ? (
            <InputGroupAddon align="inline-end" className="pr-1">
              <InputGroupButton size="icon-xs" aria-label={t("files.tree.clearSearch")} onClick={() => setQuery("")}>
                <X />
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>

        <Tooltip>
          <TooltipTrigger
            render={
              <Toggle
                size="sm"
                className="size-7 shrink-0 min-w-7 px-0"
                aria-label={t("files.tree.toggleHidden")}
                pressed={showHidden}
                onPressedChange={setShowHidden}
              />
            }
          >
            {showHidden ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
          </TooltipTrigger>
          <TooltipContent>{t("files.tree.toggleHidden")}</TooltipContent>
        </Tooltip>

        <IconActionButton
          tooltip={t("files.tree.refresh")}
          className="shrink-0"
          onClick={() => setManualRefresh((n) => n + 1)}
        >
          <RefreshCw className="size-3.5" />
        </IconActionButton>
      </div>

      {connected && missedWatches > 0 && (
        <div role="status" className="flex items-center gap-1 px-2 text-xs text-warning">
          <span>{t("files.tree.watchFailed", { count: missedWatches })}</span>
          <Button size="xs" variant="ghost" onClick={() => setManualRefresh((v) => v + 1)}>
            {t("files.tree.retry")}
          </Button>
        </div>
      )}
      {searching &&
        searchResults.partial &&
        (searchResults.partial !== "indexing" || searchResults.files.length > 0) && (
          <div role="status" className="flex items-center gap-1 px-2 py-1 text-xs text-muted-foreground">
            <span>{t(`files.tree.${searchResults.partial}`)}</span>
            {searchResults.partial !== "indexing" && (
              <Button type="button" size="xs" variant="ghost" onClick={() => setManualRefresh((n) => n + 1)}>
                {t("files.tree.retry")}
              </Button>
            )}
          </div>
        )}
      {/* Tree or Search Results */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="p-1.5">
          {searching ? (
            (searchResults.status === "loading" || searchResults.partial === "indexing") &&
            searchResults.files.length === 0 ? (
              <div className="flex h-24 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>{t(searchResults.partial ? "files.tree.indexing" : "files.tree.searching")}</span>
              </div>
            ) : searchResults.status === "error" ? (
              <div className="flex flex-col items-start gap-2 p-2">
                <RowError className="mt-0">
                  {searchResults.error !== undefined && searchResults.error !== ""
                    ? `${t("files.tree.searchFailed")} ${searchResults.error}`
                    : t("files.tree.searchFailed")}
                </RowError>
                <Button type="button" variant="outline" size="xs" onClick={() => setManualRefresh((n) => n + 1)}>
                  {t("files.tree.retry")}
                </Button>
              </div>
            ) : searchResults.files.length === 0 && searchResults.partial ? null : searchResults.files.length === 0 ? (
              <Empty className="min-h-24 border-0 py-6">
                <EmptyHeader>
                  <EmptyDescription>{t("files.tree.noMatches")}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <>
                <div
                  id={searchListId}
                  role="listbox"
                  aria-label={shortcutLabel(t("files.tree.searchPlaceholder"))}
                  className="flex flex-col gap-0.5"
                >
                  {searchResults.files.map((item, idx) => {
                    const dirLabel = item.relPath === item.name ? "" : item.relPath.slice(0, -item.name.length - 1);
                    const isSelected = idx === activeSearchIndex;
                    return (
                      <Button
                        key={item.relPath}
                        id={`${searchListId}-opt-${idx}`}
                        type="button"
                        tabIndex={-1}
                        variant="ghost"
                        size="xs"
                        role="option"
                        aria-selected={isSelected}
                        data-slot="file-search-row"
                        data-rel-path={item.relPath}
                        className="h-auto min-h-7 w-full justify-start gap-2 rounded-xl px-2 py-1.5 text-left text-xs font-normal aria-selected:bg-accent aria-selected:text-accent-foreground"
                        onMouseMove={() => {
                          if (activeSearchIdx !== idx) setActiveSearchIdx(idx);
                        }}
                        onClick={() => deps.openFile(projectId, item.relPath, isolatedSessionId)}
                      >
                        {isCodeFile(item.name) ? (
                          <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        ) : (
                          <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        )}
                        <span className="truncate font-mono text-xs font-medium text-foreground">
                          <HighlightedText text={item.name} query={query} />
                        </span>
                        {dirLabel !== "" ? (
                          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                            <HighlightedText text={dirLabel} query={query} />
                          </span>
                        ) : (
                          <span className="min-w-0 flex-1" />
                        )}
                        <DiagnosticCountPill counts={diagnosticBadges.get(item.relPath)} />
                      </Button>
                    );
                  })}
                </div>
                {searchResults.truncated && !searchResults.partial ? (
                  <div role="status" className="px-2 py-1.5 text-xs text-muted-foreground">
                    {t("files.tree.truncated")}
                  </div>
                ) : null}
              </>
            )
          ) : (
            <div
              ref={treeRef}
              role="tree"
              aria-label={t("files.tree.ariaLabel")}
              className="relative"
              style={{ height: virtual.getTotalSize() }}
            >
              {items.map((item) => {
                const row = tree.rows[item.index];
                return row ? (
                  <div
                    role="none"
                    key={item.key}
                    ref={virtual.measureElement}
                    data-index={item.index}
                    className="absolute top-0 left-0 w-full"
                    style={{ transform: `translateY(${item.start}px)` }}
                  >
                    {renderRow(row, item.index)}
                  </div>
                ) : null;
              })}
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
