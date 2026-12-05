// Project file tree panel tab (`files.tree`): lazy directory expansion, shallow watch, ripgrep search, context menu, and diagnostic badges.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type { WorkspaceEntry, WorkspaceFindFileMatch, WorkspaceListResult } from "@sokami/host-workspace/protocol";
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
import { aggregateDiagnosticBadges, type DiagnosticCounts, type FilesStore } from "../store.ts";
import { workspaceScopeKey } from "../types.ts";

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
  ): Promise<WorkspaceListResult>;
  findFiles(
    projectId: ProjectId | null,
    query: string,
    sessionId?: SessionId,
  ): Promise<{ files: readonly WorkspaceFindFileMatch[]; truncated: boolean }>;
  watchDirs(projectId: ProjectId | null, relPaths: string[], sessionId?: SessionId): Promise<void>;
  unwatchDirs(projectId: ProjectId | null, relPaths: string[], sessionId?: SessionId): Promise<void>;
  openFile(projectId: ProjectId | null, relPath: string, sessionId?: SessionId): void;
  quotePath(relPath: string): void;
  openInIde(absPath: string): void;
  revealInExplorer(absPath: string): void;
  copyPath(relPath: string): void;
}

interface DirCacheEntry {
  readonly status: "loading" | "ready" | "error";
  readonly entries: readonly WorkspaceEntry[];
  readonly error?: string;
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
  const [searchResults, setSearchResults] = useState<{
    status: "idle" | "loading" | "ready" | "error";
    files: readonly WorkspaceFindFileMatch[];
    truncated: boolean;
    error?: string;
  }>({ status: "idle", files: [], truncated: false });
  const [dirCache, setDirCache] = useState<Readonly<Record<string, DirCacheEntry>>>({});
  const [manualRefresh, setManualRefresh] = useState(0);
  const treeRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchSeq = useRef(0);
  const watchedRef = useRef<Set<string>>(new Set());
  const activeWsKeyRef = useRef<string | null>(wsKey);
  activeWsKeyRef.current = wsKey;
  const dirLoadSeqRef = useRef<Map<string, number>>(new Map());
  const loadedDirRevsRef = useRef<Map<string, number>>(new Map());
  const failedDirsRef = useRef<Set<string>>(new Set());
  const lastReloadBasisRef = useRef<{
    wsKey: string | null;
    workspacePath: string | null;
    showHidden: boolean;
    manualRefresh: number;
  } | null>(null);

  const expandedDirs = useMemo(
    () => (wsKey === null ? [] : (state.expandedByProject[wsKey] ?? [])),
    [wsKey, state.expandedByProject],
  );
  const expandedSet = useMemo(() => new Set(expandedDirs), [expandedDirs]);
  const treeRevision = wsKey === null ? 0 : (state.treeRevisionByProject[wsKey] ?? 0);
  const dirRevisions = useMemo(
    () => (wsKey === null ? {} : (state.dirRevisionByProject[wsKey] ?? {})),
    [wsKey, state.dirRevisionByProject],
  );
  const diagnosticBadges = useMemo(
    () => aggregateDiagnosticBadges(projectId === null ? undefined : state.diagnosticsByProject[projectId]),
    [projectId, state.diagnosticsByProject],
  );

  // Focus search box when `files.quickOpen` (`Ctrl+P`) fires.
  useEffect(() => {
    if (active && state.searchFocusNonce > 0) {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }
  }, [active, state.searchFocusNonce]);

  const loadDirectory = useCallback(
    (pid: ProjectId | null, sid: SessionId | undefined, relPath: string, hidden: boolean) => {
      const targetKey = workspaceScopeKey(pid, sid);
      const seqKey = `${targetKey}\0${relPath}`;
      const seq = (dirLoadSeqRef.current.get(seqKey) ?? 0) + 1;
      dirLoadSeqRef.current.set(seqKey, seq);
      setDirCache((prev) => ({
        ...prev,
        [relPath]: { status: "loading", entries: prev[relPath]?.entries ?? [] },
      }));
      void deps
        .listDir(pid, relPath, hidden, sid)
        .then((res) => {
          if (activeWsKeyRef.current !== targetKey || dirLoadSeqRef.current.get(seqKey) !== seq) return;
          failedDirsRef.current.delete(relPath);
          setDirCache((prev) => ({
            ...prev,
            [relPath]: { status: "ready", entries: res.entries },
          }));
        })
        .catch((error: unknown) => {
          if (activeWsKeyRef.current !== targetKey || dirLoadSeqRef.current.get(seqKey) !== seq) return;
          failedDirsRef.current.add(relPath);
          const message = error instanceof Error ? error.message : String(error);
          setDirCache((prev) => ({
            ...prev,
            [relPath]: { status: "error", entries: [], error: message },
          }));
        });
    },
    [deps],
  );

  // Reset directory cache and revision tracking when switching projects/worktrees/standalone sessions or relocating.
  // biome-ignore lint/correctness/useExhaustiveDependencies: explicit reset on workspace switch or relocation.
  useEffect(() => {
    dirLoadSeqRef.current.clear();
    loadedDirRevsRef.current.clear();
    failedDirsRef.current.clear();
    lastReloadBasisRef.current = null;
    setDirCache({});
    setQuery("");
    setSearchResults({ status: "idle", files: [], truncated: false });
  }, [wsKey, scope.workspacePath]);

  // Drop tracked watches & failed-dir revisions on disconnect so reconnect re-watches and retries cleanly.
  useEffect(() => {
    if (connected) return;
    watchedRef.current.clear();
    for (const rel of failedDirsRef.current) {
      loadedDirRevsRef.current.delete(rel);
    }
  }, [connected]);

  // Incrementally load only newly expanded directories or directories whose `workspace/changed` revision bumped.
  useEffect(() => {
    if (wsKey === null || !connected) return;
    const prevBasis = lastReloadBasisRef.current;
    const fullReload =
      prevBasis === null ||
      prevBasis.wsKey !== wsKey ||
      prevBasis.workspacePath !== scope.workspacePath ||
      prevBasis.showHidden !== showHidden ||
      prevBasis.manualRefresh !== manualRefresh;
    if (fullReload) {
      loadedDirRevsRef.current.clear();
      failedDirsRef.current.clear();
      lastReloadBasisRef.current = { wsKey, workspacePath: scope.workspacePath, showHidden, manualRefresh };
    }
    const targets = ["", ...expandedDirs];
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
    connected,
    showHidden,
    expandedDirs,
    dirRevisions,
    manualRefresh,
    loadDirectory,
  ]);

  // Maintain shallow chokidar watches strictly for currently visible (root + expanded) directories.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-watches when project relocation updates workspacePath.
  useEffect(() => {
    if (wsKey === null || !connected) return;
    const desired = new Set<string>(["", ...expandedDirs]);
    const toWatch: string[] = [];
    const toUnwatch: string[] = [];
    for (const rel of desired) {
      if (!watchedRef.current.has(rel)) toWatch.push(rel);
    }
    for (const rel of watchedRef.current) {
      if (!desired.has(rel)) toUnwatch.push(rel);
    }
    if (toWatch.length > 0) {
      for (const rel of toWatch) watchedRef.current.add(rel);
      void deps.watchDirs(projectId, toWatch, isolatedSessionId);
    }
    if (toUnwatch.length > 0) {
      for (const rel of toUnwatch) watchedRef.current.delete(rel);
      void deps.unwatchDirs(projectId, toUnwatch, isolatedSessionId);
    }
  }, [wsKey, scope.workspacePath, projectId, isolatedSessionId, connected, expandedDirs, deps]);

  // Unwatch all dirs for this workspace when switching, relocating, or unmounting.
  // biome-ignore lint/correctness/useExhaustiveDependencies: tears down old watches when project relocation updates workspacePath.
  useEffect(() => {
    return () => {
      if (wsKey !== null && watchedRef.current.size > 0) {
        const list = Array.from(watchedRef.current);
        watchedRef.current.clear();
        void deps.unwatchDirs(projectId, list, isolatedSessionId);
      }
    };
  }, [wsKey, scope.workspacePath, projectId, isolatedSessionId, deps]);

  // Debounced ripgrep filename search when query is non-empty (refreshes on workspace changes and manual reload).
  // biome-ignore lint/correctness/useExhaustiveDependencies: treeRevision and manualRefresh intentionally re-run search.
  useEffect(() => {
    const trimmed = query.trim();
    if (wsKey === null || !connected || trimmed === "") {
      setSearchResults({ status: "idle", files: [], truncated: false });
      return;
    }
    const seq = ++searchSeq.current;
    setSearchResults((prev) => ({ ...prev, status: "loading" }));
    const timer = setTimeout(() => {
      void deps
        .findFiles(projectId, trimmed, isolatedSessionId)
        .then((res) => {
          if (searchSeq.current !== seq) return;
          setSearchResults({ status: "ready", files: res.files, truncated: res.truncated });
        })
        .catch((error: unknown) => {
          if (searchSeq.current !== seq) return;
          const message = error instanceof Error && error.message !== "" ? error.message : String(error);
          setSearchResults({ status: "error", files: [], truncated: false, error: message });
        });
    }, 90);
    return () => clearTimeout(timer);
  }, [wsKey, projectId, isolatedSessionId, connected, query, treeRevision, manualRefresh, deps]);

  const handleTreeKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, entry: WorkspaceEntry, isExpanded: boolean): void => {
      const container = treeRef.current;
      if (container === null) return;
      const items = [...container.querySelectorAll<HTMLButtonElement>('[role="treeitem"]')];
      const idx = items.indexOf(event.currentTarget);
      if (idx === -1) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[Math.min(items.length - 1, idx + 1)]?.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        items[Math.max(0, idx - 1)]?.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0]?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        items.at(-1)?.focus();
      } else if (event.key === "ArrowRight" && entry.kind === "dir") {
        event.preventDefault();
        if (!isExpanded && wsKey !== null) store.actions.toggleDir(wsKey, entry.relPath);
        else items[Math.min(items.length - 1, idx + 1)]?.focus();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (entry.kind === "dir" && isExpanded && wsKey !== null) {
          store.actions.toggleDir(wsKey, entry.relPath);
          return;
        }
        const slash = entry.relPath.lastIndexOf("/");
        if (slash > 0) {
          const parentPath = entry.relPath.slice(0, slash);
          items.find((el) => el.dataset.relPath === parentPath)?.focus();
        }
      }
    },
    [store.actions, wsKey],
  );

  const searching = query.trim() !== "";
  const activeSearchIndex =
    searching && searchResults.files.length > 0 ? Math.min(activeSearchIdx, searchResults.files.length - 1) : -1;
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

  const renderDirEntries = (relDir: string, depth: number) => {
    const visualDepth = Math.min(depth, 10);
    const cached = dirCache[relDir];
    if (cached === undefined || (cached.status === "loading" && cached.entries.length === 0)) {
      return (
        <div
          className="flex items-center gap-1.5 py-1.5 text-xs text-muted-foreground"
          style={{ paddingLeft: `${visualDepth * 14 + 12}px` }}
        >
          <Spinner className="size-3" />
          <span>{t("files.tree.loading")}</span>
        </div>
      );
    }
    if (cached.status === "error") {
      return (
        <div className="space-y-1 py-1.5 pr-2" style={{ paddingLeft: `${visualDepth * 14 + 12}px` }}>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <RowError className="mt-0 flex-1">
              {cached.error !== undefined && cached.error !== ""
                ? `${t("files.tree.loadFailed")} ${cached.error}`
                : t("files.tree.loadFailed")}
            </RowError>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => loadDirectory(projectId, isolatedSessionId, relDir, showHidden)}
            >
              {t("files.tree.retry")}
            </Button>
          </div>
        </div>
      );
    }
    if (cached.entries.length === 0) {
      return (
        <div
          className="py-1 text-xs text-muted-foreground italic"
          style={{ paddingLeft: `${visualDepth * 14 + 26}px` }}
        >
          {t("files.tree.emptyDir")}
        </div>
      );
    }

    return cached.entries.map((entry) => {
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
                  onKeyDown={(event) => handleTreeKeyDown(event, entry, isExpanded)}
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

          {isDir && isExpanded ? renderDirEntries(entry.relPath, depth + 1) : null}
        </div>
      );
    });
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
            placeholder={t("files.tree.searchPlaceholder")}
            aria-label={t("files.tree.searchPlaceholder")}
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
              if (!searching || searchResults.files.length === 0) return;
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

      {/* Tree or Search Results */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="p-1.5">
          {searching ? (
            searchResults.status === "loading" && searchResults.files.length === 0 ? (
              <div className="flex h-24 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>{t("files.tree.loading")}</span>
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
            ) : searchResults.files.length === 0 ? (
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
                  aria-label={t("files.tree.searchPlaceholder")}
                  className="flex flex-col gap-0.5"
                >
                  {searchResults.files.map((item, idx) => {
                    const dirLabel = item.relPath === item.name ? "" : item.relPath.slice(0, -item.name.length - 1);
                    const isSelected = idx === activeSearchIndex;
                    return (
                      <button
                        key={item.relPath}
                        id={`${searchListId}-opt-${idx}`}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-slot="file-search-row"
                        data-rel-path={item.relPath}
                        className="flex min-h-6 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors outline-none hover:bg-muted aria-selected:bg-accent aria-selected:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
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
                      </button>
                    );
                  })}
                </div>
                {searchResults.truncated ? (
                  <div role="status" className="px-2 py-1.5 text-xs text-muted-foreground">
                    {t("files.tree.truncated")}
                  </div>
                ) : null}
              </>
            )
          ) : (
            <div ref={treeRef} role="tree" aria-label={t("files.tree.ariaLabel")}>
              {renderDirEntries("", 0)}
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
