// Full-text search modal mounted in `shell.overlay` (`Ctrl+Shift+F`).

import type { ProjectId, SessionId, TurnId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { Project } from "@sokami/host-projects/protocol";
import type { SearchDocKind, SearchHit, SearchStatus } from "@sokami/host-search/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "@sokami/ui-desktop/components/empty";
import { Popover, PopoverContent, PopoverTrigger } from "@sokami/ui-desktop/components/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@sokami/ui-desktop/components/select";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  Archive,
  Bot,
  ChevronDown,
  CircleAlert,
  Clock,
  Columns2,
  Folder,
  Layers,
  MessageSquare,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  compactSearchAge,
  type EnrichedSearchHit,
  filterAndEnrichHits,
  filterSelectableSessions,
  groupHitsBySession,
  nextNavIndex,
  parseHighlightedSegments,
  resolveSearchQueryParams,
  type SearchKindFilter,
  type SearchProjectFilter,
} from "../search-helpers.ts";
import { SearchPreviewPane } from "./search-preview-pane.tsx";
import { SearchSessionPicker } from "./search-session-picker.tsx";

const INITIAL_LIMIT = 40;
const LOAD_MORE_STEP = 40;
const MAX_LIMIT = 100;
const PREVIEW_HITS_PER_SESSION = 3;

export interface SearchOverlayState {
  readonly open: boolean;
  readonly initialQuery: string;
  readonly projectId: ProjectId | null;
  readonly sessionId: SessionId | null;
  readonly recentQueries: readonly string[];
}

export interface SearchDialogProps {
  readonly t: Translate;
  readonly stateSource: Source<SearchOverlayState>;
  readonly connectedSource: Source<boolean>;
  readonly sessionsSource: Source<readonly SessionSummary[]>;
  readonly projectsSource: Source<readonly Project[]>;
  onClose(): void;
  onRecordRecentQuery(query: string): void;
  onRemoveRecentQuery(query: string): void;
  onClearRecentQueries(): void;
  onQuery(params: {
    query: string;
    projectId?: ProjectId | null;
    sessionId?: SessionId;
    includeToolOutputs?: boolean;
    includeArchived?: boolean;
    includeSubagents?: boolean;
    kinds?: SearchDocKind[];
    limit?: number;
  }): Promise<{ hits: SearchHit[]; totalMs: number; hasMore: boolean }>;
  onStatus(): Promise<SearchStatus>;
  onOpenSession(sessionId: SessionId, turnId?: TurnId | null, expandTraces?: boolean): void;
  onOpenInSplit(sessionId: SessionId, turnId?: TurnId | null, expandTraces?: boolean): void;
  onCopyExcerpt(text: string): Promise<boolean>;
}

function renderSegments(text: string): ReactNode[] {
  return parseHighlightedSegments(text).map((seg) =>
    seg.highlighted ? (
      <mark key={`m-${seg.offset}`} className="rounded-[2px] bg-warning/15 px-0.5 font-medium text-warning">
        {seg.text}
      </mark>
    ) : (
      <span key={`t-${seg.offset}`}>{seg.text}</span>
    ),
  );
}

function roleLabelOf(kind: SearchDocKind, t: Translate): string {
  switch (kind) {
    case "title":
      return t("search.dialog.kindTitle");
    case "user":
      return t("search.dialog.kindUser");
    case "assistant":
      return t("search.dialog.kindAssistant");
    case "tool_output":
      return t("search.dialog.kindTool");
  }
}

export function SearchDialog({
  t,
  stateSource,
  connectedSource,
  sessionsSource,
  projectsSource,
  onClose,
  onRecordRecentQuery,
  onRemoveRecentQuery,
  onClearRecentQueries,
  onQuery,
  onStatus,
  onOpenSession,
  onOpenInSplit,
  onCopyExcerpt,
}: SearchDialogProps) {
  const overlay = useSyncExternalStore(stateSource.subscribe, stateSource.getSnapshot);
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);
  const sessions = useSyncExternalStore(sessionsSource.subscribe, sessionsSource.getSnapshot);
  const projects = useSyncExternalStore(projectsSource.subscribe, projectsSource.getSnapshot);

  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState<SearchProjectFilter>("all");
  const [sessionFilter, setSessionFilter] = useState<SessionId | null>(null);
  const [kindFilter, setKindFilter] = useState<SearchKindFilter>("all");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [includeSubagents, setIncludeSubagents] = useState(false);
  const [groupBySession, setGroupBySession] = useState(true);
  const [limit, setLimit] = useState(INITIAL_LIMIT);
  const [expandedState, setExpandedState] = useState<{ key: string; ids: readonly SessionId[] }>({
    key: "",
    ids: [],
  });

  const [rawHits, setRawHits] = useState<readonly SearchHit[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [totalMs, setTotalMs] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [status, setStatus] = useState<SearchStatus | null>(null);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const reqGenRef = useRef(0);
  const loadingSlow = useLasting(loading);

  // Refresh clock while dialog is open for accurate relative ages.
  useEffect(() => {
    if (!overlay.open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [overlay.open]);

  // Sync initialQuery and auto-focus + select existing query text on dialog open.
  useEffect(() => {
    if (!overlay.open) return;
    if (overlay.initialQuery !== "") {
      setQuery(overlay.initialQuery);
      setLimit(INITIAL_LIMIT);
    }
    const timer = setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 20);
    return () => clearTimeout(timer);
  }, [overlay.open, overlay.initialQuery]);

  // Refresh index status on dialog open or reconnect.
  useEffect(() => {
    if (!overlay.open || !connected) return;
    void onStatus()
      .then((next) => setStatus(next))
      .catch(() => {});
  }, [overlay.open, connected, onStatus]);

  const sessionsById = useMemo(() => {
    const map = new Map<SessionId, SessionSummary>();
    for (const session of sessions) map.set(session.id, session);
    return map;
  }, [sessions]);

  const projectsById = useMemo(() => {
    const map = new Map<ProjectId, Project>();
    for (const project of projects) map.set(project.id, project);
    return map;
  }, [projects]);

  const effectiveProjectFilter: SearchProjectFilter =
    projectFilter.startsWith("project:") && !projectsById.has(projectFilter.slice("project:".length) as ProjectId)
      ? "all"
      : projectFilter;

  const effectiveSessionId: SessionId | null =
    sessionFilter !== null && sessionsById.has(sessionFilter) ? sessionFilter : null;
  const selectedSession = effectiveSessionId === null ? undefined : sessionsById.get(effectiveSessionId);

  const selectableSessions = useMemo(
    () =>
      filterSelectableSessions(sessions, {
        projectFilter: effectiveProjectFilter,
        includeArchived,
      }),
    [sessions, effectiveProjectFilter, includeArchived],
  );

  const trimmedQuery = query.trim();
  const expansionKey = `${trimmedQuery}|${effectiveProjectFilter}|${effectiveSessionId ?? ""}|${kindFilter}`;

  // Debounced live query.
  useEffect(() => {
    void refreshSeq;
    if (!overlay.open) return;
    if (trimmedQuery === "") {
      setRawHits([]);
      setHasMore(false);
      setTotalMs(null);
      setQueryError(null);
      setLoading(false);
      setSelectedIndex(0);
      return;
    }
    if (!connected) {
      setLoading(false);
      return;
    }
    const gen = ++reqGenRef.current;
    const timer = setTimeout(() => {
      setLoading(true);
      setQueryError(null);
      const params = resolveSearchQueryParams({
        query: trimmedQuery,
        projectFilter: effectiveProjectFilter,
        sessionId: effectiveSessionId,
        kindFilter,
        includeArchived,
        includeSubagents,
        limit,
      });
      void onQuery(params)
        .then((res) => {
          if (reqGenRef.current !== gen) return;
          setRawHits(res.hits);
          setHasMore(res.hasMore);
          setTotalMs(res.totalMs);
          setSelectedIndex(0);
        })
        .catch((error) => {
          if (reqGenRef.current !== gen) return;
          const message = error instanceof Error ? error.message : String(error);
          setRawHits([]);
          setHasMore(false);
          setTotalMs(null);
          setQueryError(message);
        })
        .finally(() => {
          if (reqGenRef.current === gen) setLoading(false);
        });
    }, 100);
    return () => clearTimeout(timer);
  }, [
    overlay.open,
    connected,
    trimmedQuery,
    effectiveProjectFilter,
    effectiveSessionId,
    kindFilter,
    includeArchived,
    includeSubagents,
    limit,
    refreshSeq,
    onQuery,
  ]);

  const effectiveIncludeArchived = includeArchived || effectiveSessionId !== null;

  const enrichedHits = useMemo(
    () => filterAndEnrichHits(rawHits, sessionsById, projectsById, { includeArchived: effectiveIncludeArchived }),
    [rawHits, sessionsById, projectsById, effectiveIncludeArchived],
  );

  // Group by session by default (and always when scoped to a single session so its title isn't repeated on every row).
  const shouldGroup = groupBySession || selectedSession !== undefined;

  const groupedHits = useMemo(
    () => (shouldGroup ? groupHitsBySession(enrichedHits) : null),
    [shouldGroup, enrichedHits],
  );

  const expandedIds = useMemo(
    () => new Set(expandedState.key === expansionKey ? expandedState.ids : []),
    [expandedState, expansionKey],
  );

  // When multiple sessions match, cap each session to top 3 hits by default so every matching session stays visible immediately!
  const visibleGroups = useMemo(() => {
    if (groupedHits === null) return null;
    const capPerGroup = groupedHits.length > 1 && selectedSession === undefined;
    return groupedHits.map((group) => {
      const expanded =
        !capPerGroup || expandedIds.has(group.sessionId) || group.hits.length <= PREVIEW_HITS_PER_SESSION;
      const visibleHits = expanded ? group.hits : group.hits.slice(0, PREVIEW_HITS_PER_SESSION);
      return {
        ...group,
        visibleHits,
        hiddenCount: group.hits.length - visibleHits.length,
      };
    });
  }, [groupedHits, selectedSession, expandedIds]);

  // Ordered hits matching exact rendered order so keyboard arrows always stay aligned with visible rows.
  const orderedHits = useMemo(
    () => (visibleGroups !== null ? visibleGroups.flatMap((group) => group.visibleHits) : enrichedHits),
    [visibleGroups, enrichedHits],
  );

  const navigableCount = trimmedQuery === "" ? 0 : orderedHits.length;
  const clampedIndex = navigableCount === 0 ? 0 : Math.min(selectedIndex, navigableCount - 1);

  // Keep selected option scrolled smoothly inside the viewport during keyboard navigation.
  useEffect(() => {
    if (!overlay.open || navigableCount === 0) return;
    const container = listRef.current;
    if (container === null) return;
    const el = container.querySelector<HTMLElement>(`[data-search-index="${clampedIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [overlay.open, clampedIndex, navigableCount]);

  const formatAge = useCallback(
    (timestamp: number): string => {
      const age = compactSearchAge(timestamp, now);
      return age.unit === "now" ? t("search.dialog.justNow") : `${age.value}${age.unit}`;
    },
    [now, t],
  );

  const handleSelectProject = (nextFilter: SearchProjectFilter): void => {
    setProjectFilter(nextFilter);
    setSessionFilter(null);
    setLimit(INITIAL_LIMIT);
  };

  const handleSelectSession = (nextId: SessionId | null): void => {
    setSessionFilter(nextId);
    setLimit(INITIAL_LIMIT);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleExpandGroup = (sessionId: SessionId): void => {
    setExpandedState((prev) => {
      const base = prev.key === expansionKey ? prev.ids : [];
      if (base.includes(sessionId)) return prev;
      return { key: expansionKey, ids: [...base, sessionId] };
    });
  };

  const openHit = (hit: EnrichedSearchHit, inSplit = false): void => {
    if (trimmedQuery !== "") onRecordRecentQuery(trimmedQuery);
    const expandTraces = hit.kind === "tool_output";
    if (inSplit) onOpenInSplit(hit.sessionId, hit.turnId, expandTraces);
    else onOpenSession(hit.sessionId, hit.turnId, expandTraces);
    onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      (event.key === "Home" && event.ctrlKey) ||
      (event.key === "End" && event.ctrlKey)
    ) {
      if (navigableCount === 0) return;
      event.preventDefault();
      setSelectedIndex((prev) =>
        nextNavIndex(
          Math.min(prev, navigableCount - 1),
          navigableCount,
          event.key as "ArrowDown" | "ArrowUp" | "Home" | "End",
        ),
      );
      return;
    }
    if (event.key === "Enter") {
      if (trimmedQuery === "") return;
      const inSplit = event.ctrlKey || event.metaKey;
      const active = orderedHits[clampedIndex];
      if (active !== undefined) {
        event.preventDefault();
        openHit(active, inSplit);
      }
    }
  };

  const selectedProjectLabel = (() => {
    if (effectiveProjectFilter === "all") return t("search.dialog.scopeAllProjects");
    if (effectiveProjectFilter === "none") return t("search.dialog.projectNone");
    const id = effectiveProjectFilter.slice("project:".length) as ProjectId;
    return projectsById.get(id)?.name ?? t("search.dialog.scopeAllProjects");
  })();

  const activeScopeHint = (() => {
    if (selectedSession !== undefined) {
      return t("search.dialog.scopeHintSession", { title: selectedSession.title || t("search.dialog.untitled") });
    }
    if (effectiveProjectFilter === "none") {
      return t("search.dialog.scopeHintNone");
    }
    if (effectiveProjectFilter.startsWith("project:")) {
      return t("search.dialog.scopeHintProject", { name: selectedProjectLabel });
    }
    return t("search.dialog.scopeHintAll");
  })();

  const extraFilterCount = Number(includeArchived) + Number(includeSubagents);
  const matchedSessionCount = useMemo(
    () => new Set(enrichedHits.map((hit) => hit.groupSessionId)).size,
    [enrichedHits],
  );

  const activeHit = trimmedQuery !== "" ? orderedHits[clampedIndex] : undefined;
  const activeOptionId = navigableCount > 0 ? `sokami-search-option-${clampedIndex}` : undefined;
  const hiddenOnlyArchived =
    trimmedQuery !== "" && !effectiveIncludeArchived && rawHits.length > 0 && enrichedHits.length === 0;

  const renderGroupedHitRow = (hit: EnrichedSearchHit, flatIndex: number) => {
    const selected = flatIndex === clampedIndex;
    const roleLabel = roleLabelOf(hit.kind, t);
    const isTitleHit = hit.kind === "title";

    return (
      <div
        key={`${hit.sessionId}:${hit.seq}:${hit.kind}`}
        id={`sokami-search-option-${flatIndex}`}
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        data-search-index={flatIndex}
        onMouseEnter={() => setSelectedIndex(flatIndex)}
        className={cn(
          "group/hit flex items-start gap-2 rounded-lg px-2.5 py-2 transition-colors",
          selected ? "bg-accent text-accent-foreground" : "hover:bg-muted/50",
        )}
      >
        <button
          type="button"
          tabIndex={-1}
          onClick={() => openHit(hit, false)}
          className="flex min-w-0 flex-1 items-start gap-2.5 text-left outline-none"
        >
          {/* Clean fixed-width typographic role label (no bulky filled pill box) */}
          <span className="w-7 shrink-0 text-[11px] leading-5 font-medium text-muted-foreground/80">{roleLabel}</span>

          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            {hit.isSubagent ||
            hit.matchMode === "session" ||
            (hit.kind === "tool_output" && hit.toolName !== undefined) ? (
              <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                {hit.kind === "tool_output" && hit.toolName !== undefined ? (
                  <span className="font-mono">{hit.toolName}</span>
                ) : null}
                {hit.isSubagent ? (
                  <span className="inline-flex items-center gap-1">
                    <Bot className="size-3 shrink-0" aria-hidden="true" />
                    <span>
                      {hit.agentRole !== undefined
                        ? t("search.dialog.subagentRole", { role: hit.agentRole })
                        : t("search.dialog.subagentBadge")}
                    </span>
                  </span>
                ) : null}
                {hit.matchMode === "session" ? <span>{t("search.dialog.sessionMatch")}</span> : null}
              </div>
            ) : null}

            <p
              className={cn(
                "text-[13px] leading-5 text-foreground",
                isTitleHit ? "truncate font-medium" : "line-clamp-2",
              )}
            >
              {renderSegments(hit.snippet)}
            </p>
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          <span className="text-[11px] leading-5 text-muted-foreground/75 tabular-nums">
            {formatAge(hit.createdAt)}
          </span>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  tabIndex={-1}
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("search.dialog.openInSplitTip")}
                  className={cn(
                    "size-5 text-muted-foreground transition-opacity hover:text-foreground",
                    selected ? "opacity-100" : "opacity-0 group-hover/hit:opacity-100",
                  )}
                  onClick={() => openHit(hit, true)}
                />
              }
            >
              <Columns2 className="size-3" />
            </TooltipTrigger>
            <TooltipContent side="left">{t("search.dialog.openInSplitTip")}</TooltipContent>
          </Tooltip>
        </div>
      </div>
    );
  };

  const renderFlatHitRow = (hit: EnrichedSearchHit, flatIndex: number) => {
    const selected = flatIndex === clampedIndex;
    const roleLabel = roleLabelOf(hit.kind, t);
    const isTitleHit = hit.kind === "title";

    return (
      <div
        key={`${hit.sessionId}:${hit.seq}:${hit.kind}`}
        id={`sokami-search-option-${flatIndex}`}
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        data-search-index={flatIndex}
        onMouseEnter={() => setSelectedIndex(flatIndex)}
        className={cn(
          "group/hit flex items-start gap-2 rounded-lg px-2.5 py-2 transition-colors",
          selected ? "bg-accent text-accent-foreground" : "hover:bg-muted/50",
        )}
      >
        <button
          type="button"
          tabIndex={-1}
          onClick={() => openHit(hit, false)}
          className="flex min-w-0 flex-1 flex-col gap-0.5 text-left outline-none"
        >
          {/* Line 1: Session title + project context (strict single non-wrapping line) */}
          <div className="flex min-w-0 items-center gap-1.5">
            <MessageSquare className="size-3 shrink-0 text-muted-foreground/80" aria-hidden="true" />
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {isTitleHit && !hit.isSubagent
                ? renderSegments(hit.snippet)
                : hit.groupSessionTitle || t("search.dialog.untitled")}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground/45">·</span>
            <span className="max-w-[110px] shrink-0 truncate text-[11px] text-muted-foreground/80">
              {hit.projectLabel ?? t("search.dialog.projectNone")}
            </span>
            {hit.archived ? (
              <Badge variant="outline" className="h-4 shrink-0 px-1 text-[10px] font-normal text-muted-foreground">
                {t("search.dialog.archivedBadge")}
              </Badge>
            ) : null}
          </div>

          {/* Line 2: Clean typographic role label + snippet */}
          <div className="flex items-start gap-2.5">
            <span className="w-7 shrink-0 text-[11px] leading-5 font-medium text-muted-foreground/80">{roleLabel}</span>
            {hit.isSubagent ? (
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] leading-5 text-muted-foreground">
                <Bot className="size-3" aria-hidden="true" />
                <span>{hit.agentRole ?? t("search.dialog.subagentBadge")}</span>
              </span>
            ) : null}
            {!(isTitleHit && !hit.isSubagent) ? (
              <p className="min-w-0 flex-1 line-clamp-2 text-[13px] leading-5 text-foreground/90">
                {renderSegments(hit.snippet)}
              </p>
            ) : null}
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          <span className="text-[11px] leading-5 text-muted-foreground/75 tabular-nums">
            {formatAge(hit.createdAt)}
          </span>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  tabIndex={-1}
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("search.dialog.openInSplitTip")}
                  className={cn(
                    "size-5 text-muted-foreground transition-opacity hover:text-foreground",
                    selected ? "opacity-100" : "opacity-0 group-hover/hit:opacity-100",
                  )}
                  onClick={() => openHit(hit, true)}
                />
              }
            >
              <Columns2 className="size-3" />
            </TooltipTrigger>
            <TooltipContent side="left">{t("search.dialog.openInSplitTip")}</TooltipContent>
          </Tooltip>
        </div>
      </div>
    );
  };

  return (
    <Dialog
      open={overlay.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent className="w-[min(860px,calc(100vw-2rem))] max-w-none gap-0 overflow-hidden p-0 sm:max-w-none">
        <DialogTitle className="sr-only">{t("search.dialog.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("search.dialog.hint")}</DialogDescription>

        {/* Clean Spotlight-style Search Header */}
        <div className="flex h-12 items-center gap-2 border-b border-border px-3.5">
          {loadingSlow ? (
            <Spinner className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={navigableCount > 0}
            aria-controls="sokami-search-listbox"
            aria-activedescendant={activeOptionId}
            aria-label={t("search.dialog.title")}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setLimit(INITIAL_LIMIT);
            }}
            onKeyDown={handleKeyDown}
            placeholder={t("search.dialog.placeholder")}
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />

          {query !== "" ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("search.dialog.clear")}
              className="shrink-0 text-muted-foreground hover:text-foreground"
              onClick={() => {
                setQuery("");
                setLimit(INITIAL_LIMIT);
                inputRef.current?.focus();
              }}
            >
              <X className="size-3.5" />
            </Button>
          ) : null}

          <DialogClose
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="shrink-0 text-muted-foreground hover:text-foreground"
                aria-label={t("search.dialog.close")}
              />
            }
          >
            <X className="size-4" />
          </DialogClose>
        </div>

        {/* Clean Single-Row Search Filter Bar */}
        <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-3.5 py-2 text-xs">
          <Select
            value={effectiveProjectFilter}
            onValueChange={(next) => {
              if (typeof next === "string") {
                handleSelectProject(next as SearchProjectFilter);
              }
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={t("search.dialog.projectFilterLabel")}
              className="max-w-44 bg-background! text-xs"
            >
              <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <SelectValue>{selectedProjectLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent
              align="start"
              alignItemWithTrigger={false}
              aria-label={t("search.dialog.projectFilterLabel")}
              className="min-w-44"
            >
              <SelectItem value="all" className="text-xs">
                {t("search.dialog.scopeAllProjects")}
              </SelectItem>
              {projects.length > 0 ? <SelectSeparator /> : null}
              {projects.map((project) => (
                <SelectItem key={project.id} value={`project:${project.id}`} className="text-xs">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate">{project.name}</span>
                    {project.id === overlay.projectId ? (
                      <Badge variant="secondary" className="h-4 px-1 text-[10px] font-normal text-muted-foreground">
                        {t("search.dialog.currentBadge")}
                      </Badge>
                    ) : null}
                  </span>
                </SelectItem>
              ))}
              <SelectSeparator />
              <SelectItem value="none" className="text-xs">
                {t("search.dialog.projectNone")}
              </SelectItem>
            </SelectContent>
          </Select>

          <SearchSessionPicker
            t={t}
            projectFilter={effectiveProjectFilter}
            projectsById={projectsById}
            currentSessionId={overlay.sessionId}
            selectedSession={selectedSession}
            sessions={selectableSessions}
            onSelect={handleSelectSession}
          />

          <ToggleGroup
            variant="outline"
            size="sm"
            spacing={0}
            aria-label={t("search.dialog.kindFilterLabel")}
            value={[kindFilter]}
            onValueChange={(value) => {
              const next = value[0];
              if (
                next === "all" ||
                next === "user" ||
                next === "assistant" ||
                next === "title" ||
                next === "tool_output"
              ) {
                setKindFilter(next);
                setLimit(INITIAL_LIMIT);
              }
            }}
          >
            <ToggleGroupItem value="all" className="text-xs font-normal">
              {t("search.dialog.kindAll")}
            </ToggleGroupItem>
            <ToggleGroupItem value="user" className="text-xs font-normal">
              {t("search.dialog.kindUser")}
            </ToggleGroupItem>
            <ToggleGroupItem value="assistant" className="text-xs font-normal">
              {t("search.dialog.kindAssistant")}
            </ToggleGroupItem>
            <ToggleGroupItem value="title" className="text-xs font-normal">
              {t("search.dialog.kindTitle")}
            </ToggleGroupItem>
            <ToggleGroupItem value="tool_output" className="text-xs font-normal">
              {t("search.dialog.kindTool")}
            </ToggleGroupItem>
          </ToggleGroup>

          <div className="ml-auto flex items-center gap-1.5">
            {selectedSession === undefined ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant={groupBySession ? "secondary" : "outline"}
                      aria-pressed={groupBySession}
                      aria-label={
                        groupBySession ? t("search.dialog.ungroupBySession") : t("search.dialog.groupBySession")
                      }
                      className={cn(!groupBySession && "bg-background! text-muted-foreground hover:text-foreground")}
                      onClick={() => setGroupBySession((current) => !current)}
                    >
                      <Layers className="size-3.5" />
                    </Button>
                  }
                />
                <TooltipContent side="bottom" sideOffset={6}>
                  {groupBySession ? t("search.dialog.ungroupBySession") : t("search.dialog.groupBySession")}
                </TooltipContent>
              </Tooltip>
            ) : null}

            <Popover>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    size="sm"
                    variant={extraFilterCount > 0 ? "secondary" : "outline"}
                    aria-label={t("search.dialog.moreFiltersLabel")}
                    className={cn(
                      "h-7 gap-1.5 px-2 text-xs font-normal",
                      extraFilterCount === 0 && "bg-background! text-muted-foreground hover:text-foreground",
                    )}
                  />
                }
              >
                <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                <span>{t("search.dialog.moreFilters")}</span>
                {extraFilterCount > 0 ? (
                  <Badge variant="default" className="h-4 min-w-4 justify-center px-1 text-[10px] tabular-nums">
                    {extraFilterCount}
                  </Badge>
                ) : null}
              </PopoverTrigger>
              <PopoverContent align="end" sideOffset={6} className="w-72 p-3">
                <div className="flex flex-col gap-3">
                  <div className="flex items-start justify-between gap-3">
                    <label htmlFor="search-opt-archived" className="flex cursor-pointer flex-col gap-0.5">
                      <span className="text-xs font-medium text-foreground">
                        {t("search.dialog.includeArchivedFull")}
                      </span>
                      <span className="text-[11px] leading-snug text-muted-foreground">
                        {t("search.dialog.includeArchivedHint")}
                      </span>
                    </label>
                    <Switch id="search-opt-archived" checked={includeArchived} onCheckedChange={setIncludeArchived} />
                  </div>

                  <div className="flex items-start justify-between gap-3">
                    <label htmlFor="search-opt-subagents" className="flex cursor-pointer flex-col gap-0.5">
                      <span className="text-xs font-medium text-foreground">
                        {t("search.dialog.includeSubagentsFull")}
                      </span>
                      <span className="text-[11px] leading-snug text-muted-foreground">
                        {t("search.dialog.includeSubagentsHint")}
                      </span>
                    </label>
                    <Switch
                      id="search-opt-subagents"
                      checked={includeSubagents}
                      onCheckedChange={(checked) => {
                        setIncludeSubagents(checked);
                        setLimit(INITIAL_LIMIT);
                      }}
                    />
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {/* Disconnected Banner */}
        {!connected ? (
          <div className="flex items-center gap-2 border-b border-border bg-warning/10 px-3.5 py-2 text-xs text-warning">
            <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{t("search.dialog.disconnected")}</span>
          </div>
        ) : null}

        {/* Body: Left Results/Empty-ScopePrompt + Optional Wide-Screen Context Preview */}
        <div className="flex h-[min(480px,60dvh)] min-h-[280px] overflow-hidden">
          <div ref={listRef} className="min-w-0 flex-1 overflow-y-auto px-2 py-1.5">
            {trimmedQuery === "" ? (
              <div className="flex h-full flex-col gap-3">
                {overlay.recentQueries.length > 0 ? (
                  <section className="flex flex-col gap-1.5 px-1.5 pt-1">
                    <div className="flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                        <Clock className="size-3" aria-hidden="true" />
                        <span>{t("search.dialog.recentSearches")}</span>
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-5 px-1.5 text-xs text-muted-foreground"
                        onClick={onClearRecentQueries}
                      >
                        {t("search.dialog.clearRecentSearches")}
                      </Button>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {overlay.recentQueries.map((item) => (
                        <span
                          key={item}
                          className="inline-flex items-center rounded-full border border-border bg-muted/40 pl-2.5 pr-1 text-xs text-foreground transition-colors hover:bg-muted"
                        >
                          <button
                            type="button"
                            className="max-w-44 truncate py-0.5 text-left outline-none focus-visible:underline"
                            onClick={() => {
                              setQuery(item);
                              setLimit(INITIAL_LIMIT);
                              inputRef.current?.focus();
                            }}
                          >
                            {item}
                          </button>
                          <button
                            type="button"
                            aria-label={t("search.dialog.removeRecentSearch", { query: item })}
                            className="ml-0.5 inline-flex size-4 items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground"
                            onClick={() => onRemoveRecentQuery(item)}
                          >
                            <X className="size-2.5" />
                          </button>
                        </span>
                      ))}
                    </div>
                  </section>
                ) : null}

                <Empty className="min-h-48 flex-1 border-0">
                  <EmptyHeader>
                    <EmptyDescription className="text-foreground/80">{activeScopeHint}</EmptyDescription>
                    <EmptyDescription className="text-xs text-muted-foreground">
                      {t("search.dialog.scopeSubHint")}
                    </EmptyDescription>
                  </EmptyHeader>
                  {selectedSession !== undefined ? (
                    <EmptyContent>
                      <Button type="button" variant="outline" size="sm" onClick={() => handleSelectSession(null)}>
                        {t("search.dialog.clearSessionFilter")}
                      </Button>
                    </EmptyContent>
                  ) : null}
                </Empty>
              </div>
            ) : queryError !== null ? (
              <div className="p-1.5">
                <Alert variant="destructive">
                  <CircleAlert aria-hidden="true" />
                  <AlertTitle>{t("search.dialog.failed", { message: "" }).replace(/[：:]\s*$/, "")}</AlertTitle>
                  <AlertDescription>
                    <Details text={queryError} />
                  </AlertDescription>
                  <AlertAction>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!connected}
                      onClick={() => setRefreshSeq((seq) => seq + 1)}
                    >
                      {t("search.dialog.retry")}
                    </Button>
                  </AlertAction>
                </Alert>
              </div>
            ) : orderedHits.length === 0 && !loading ? (
              <Empty className="min-h-60 border-0">
                <EmptyHeader>
                  <EmptyDescription>
                    {hiddenOnlyArchived ? t("search.dialog.emptyAllArchived") : t("search.dialog.empty")}
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {hiddenOnlyArchived || (!includeArchived && selectedSession === undefined) ? (
                      <Button type="button" variant="outline" size="sm" onClick={() => setIncludeArchived(true)}>
                        {t("search.dialog.relaxIncludeArchived")}
                      </Button>
                    ) : null}
                    {selectedSession !== undefined ? (
                      <Button type="button" variant="outline" size="sm" onClick={() => handleSelectSession(null)}>
                        {t("search.dialog.relaxAllSessions")}
                      </Button>
                    ) : null}
                    {selectedSession === undefined && effectiveProjectFilter !== "all" ? (
                      <Button type="button" variant="outline" size="sm" onClick={() => handleSelectProject("all")}>
                        {t("search.dialog.relaxAllProjects")}
                      </Button>
                    ) : null}
                    {kindFilter === "all" ? (
                      <Button type="button" variant="outline" size="sm" onClick={() => setKindFilter("tool_output")}>
                        {t("search.dialog.relaxToolOutputs")}
                      </Button>
                    ) : (
                      <Button type="button" variant="outline" size="sm" onClick={() => setKindFilter("all")}>
                        {t("search.dialog.relaxAllKinds")}
                      </Button>
                    )}
                    {!includeSubagents ? (
                      <Button type="button" variant="outline" size="sm" onClick={() => setIncludeSubagents(true)}>
                        {t("search.dialog.relaxIncludeSubagents")}
                      </Button>
                    ) : null}
                  </div>
                </EmptyContent>
              </Empty>
            ) : (
              <div
                id="sokami-search-listbox"
                role="listbox"
                aria-label={t("search.dialog.title")}
                className="flex flex-col"
              >
                {visibleGroups !== null
                  ? (() => {
                      let cursor = 0;
                      return visibleGroups.map((group, groupIdx) => (
                        <section
                          key={group.sessionId}
                          className={cn(groupIdx > 0 && "mt-2 border-t border-border/50 pt-2")}
                        >
                          {/* Clean borderless sticky session header glued to its own hits */}
                          <div className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-background/95 px-2.5 py-1.5 backdrop-blur-xs">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="min-w-0 truncate text-xs font-semibold text-foreground">
                                {group.sessionTitle || t("search.dialog.untitled")}
                              </span>
                              <span className="shrink-0 text-xs text-muted-foreground/45">·</span>
                              <span className="max-w-[120px] shrink-0 truncate text-[11px] text-muted-foreground/75">
                                {group.projectLabel ?? t("search.dialog.projectNone")}
                              </span>
                              {group.archived ? (
                                <Badge
                                  variant="outline"
                                  className="h-4 shrink-0 gap-0.5 px-1 text-[10px] font-normal text-muted-foreground"
                                >
                                  <Archive className="size-2.5" aria-hidden="true" />
                                  <span>{t("search.dialog.archivedBadge")}</span>
                                </Badge>
                              ) : null}
                            </div>
                            <span className="shrink-0 text-[11px] text-muted-foreground/65 tabular-nums">
                              {t("search.dialog.sessionHitsCount", { count: group.hits.length })}
                            </span>
                          </div>

                          <div className="flex flex-col gap-0.5">
                            {group.visibleHits.map((hit) => {
                              const idx = cursor;
                              cursor += 1;
                              return renderGroupedHitRow(hit, idx);
                            })}
                          </div>

                          {group.hiddenCount > 0 ? (
                            <button
                              type="button"
                              onClick={() => handleExpandGroup(group.sessionId)}
                              className="mt-0.5 inline-flex items-center gap-1 rounded-md py-1 pl-[48px] pr-2 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                            >
                              <ChevronDown className="size-3" aria-hidden="true" />
                              <span>{t("search.dialog.expandMoreHits", { count: group.hiddenCount })}</span>
                            </button>
                          ) : null}
                        </section>
                      ));
                    })()
                  : orderedHits.map((hit, idx) => renderFlatHitRow(hit, idx))}

                {hasMore && limit < MAX_LIMIT ? (
                  <div className="flex justify-center pt-2 pb-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={loading || !connected}
                      onClick={() => setLimit((prev) => Math.min(MAX_LIMIT, prev + LOAD_MORE_STEP))}
                    >
                      {loadingSlow ? <Spinner className="size-3.5" /> : null}
                      <span>{t("search.dialog.loadMore")}</span>
                    </Button>
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {activeHit !== undefined ? (
            <SearchPreviewPane
              hit={activeHit}
              t={t}
              onOpen={(hit) => openHit(hit, false)}
              onOpenInSplit={(hit) => openHit(hit, true)}
              onCopyExcerpt={onCopyExcerpt}
            />
          ) : null}
        </div>

        {/* Informative Footer Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-3.5 py-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            {totalMs !== null && trimmedQuery !== "" ? (
              matchedSessionCount > 1 ? (
                hasMore ? (
                  t("search.dialog.statsGroupedMore", {
                    sessions: matchedSessionCount,
                    count: enrichedHits.length,
                    ms: totalMs,
                  })
                ) : (
                  t("search.dialog.statsGrouped", {
                    sessions: matchedSessionCount,
                    count: enrichedHits.length,
                    ms: totalMs,
                  })
                )
              ) : hasMore ? (
                t("search.dialog.statsMore", { count: enrichedHits.length, ms: totalMs })
              ) : (
                t("search.dialog.stats", { count: enrichedHits.length, ms: totalMs })
              )
            ) : status === null ? (
              ""
            ) : status.indexing ? (
              <>
                <Spinner className="size-3" />
                <span>{t("search.dialog.indexing")}</span>
              </>
            ) : (
              t("search.dialog.statusSummary", {
                sessions: status.indexedSessions,
                docs: status.documentCount,
              })
            )}
          </span>
          <span className="hidden sm:inline">{t("search.dialog.footerNav")}</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
