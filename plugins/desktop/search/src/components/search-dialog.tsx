// Full-text search modal mounted in `shell.overlay` (`Ctrl+Shift+F`).

import type { ItemId, ProjectId, SessionId, TurnId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { SourceHook } from "@sokami/desktop-slots";
import type { Project } from "@sokami/host-projects/protocol";
import type { SearchDocKind, SearchHit, SearchStatus } from "@sokami/host-search/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { ButtonGroup } from "@sokami/ui-desktop/components/button-group";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { Field, FieldContent, FieldDescription, FieldLabel } from "@sokami/ui-desktop/components/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@sokami/ui-desktop/components/popover";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@sokami/ui-desktop/components/select";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { macKeyboard, primaryModifier, shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  Archive,
  Bot,
  ChevronDown,
  CircleAlert,
  Clock,
  Columns2,
  Eye,
  Folder,
  Layers,
  MessageSquare,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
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
import { useIndexStatus } from "./use-index-status.ts";

const INITIAL_LIMIT = 40;
const LOAD_MORE_STEP = 40;
const MAX_LIMIT = 100;
const PREVIEW_HITS_PER_SESSION = 3;
const EMPTY_RESULTS: readonly SearchHit[] = [];

export interface SearchOverlayState {
  readonly open: boolean;
  readonly initialQuery: string;
  readonly projectId: ProjectId | null;
  readonly sessionId: SessionId | null;
  readonly recentQueries: readonly string[];
}

export interface SearchDialogProps {
  readonly t: Translate;
  readonly useState: SourceHook<SearchOverlayState>;
  readonly useConnected: SourceHook<boolean>;
  readonly useSessions: SourceHook<readonly SessionSummary[]>;
  readonly useProjects: SourceHook<readonly Project[]>;
  formatRelativeTime(timestamp: number, now?: number): string;
  onClose(): void;
  onRecordRecentQuery(query: string): void;
  onRemoveRecentQuery(query: string): void;
  onClearRecentQueries(): void;
  onQuery(
    params: {
      query: string;
      projectId?: ProjectId | null;
      sessionId?: SessionId;
      includeToolOutputs?: boolean;
      includeArchived?: boolean;
      includeSubagents?: boolean;
      kinds?: SearchDocKind[];
      limit?: number;
    },
    signal: AbortSignal,
  ): Promise<{ hits: SearchHit[]; totalMs: number; hasMore: boolean }>;
  onStatus(): Promise<SearchStatus>;
  onOpenSession(sessionId: SessionId, turnId?: TurnId | null, expandTraces?: boolean, itemId?: ItemId): void;
  onOpenInSplit(sessionId: SessionId, turnId?: TurnId | null, expandTraces?: boolean, itemId?: ItemId): void;
  onCopyExcerpt(text: string): Promise<boolean>;
}

function renderSegments(text: string): ReactNode[] {
  return parseHighlightedSegments(text).map((seg) =>
    seg.highlighted ? (
      <mark key={`m-${seg.offset}`} className="rounded-[3px] bg-warning/25 px-0.5 text-warning ring-1 ring-warning/30">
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

export function SearchDialog(props: SearchDialogProps) {
  // Subscribe ONLY to overlay open state when closed so background session/project updates never re-render this modal.
  const overlay = props.useState();
  if (!overlay.open) return null;
  return <SearchDialogContent {...props} overlay={overlay} />;
}

function SearchDialogContent({
  t,
  overlay,
  useConnected,
  useSessions,
  useProjects,
  formatRelativeTime,
  onClose,
  onRecordRecentQuery,
  onRemoveRecentQuery,
  onClearRecentQueries,
  onQuery,
  onStatus,
  onOpenSession,
  onOpenInSplit,
  onCopyExcerpt,
}: SearchDialogProps & { readonly overlay: SearchOverlayState }) {
  const connected = useConnected();
  const sessions = useSessions();
  const projects = useProjects();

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

  const [selectedIndex, setSelectedIndex] = useState(0);
  const { status, unavailable } = useIndexStatus(overlay.open && connected, onStatus);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [mobilePreviewOpen, setMobilePreviewOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Refresh clock while dialog is open for accurate relative ages.
  useEffect(() => {
    if (!overlay.open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [overlay.open]);

  // Reset mobile preview split flag whenever the viewport widens past `md` (`768px`).
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = (event: MediaQueryListEvent): void => {
      if (event.matches) setMobilePreviewOpen(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Sync initialQuery and auto-focus + select existing query text on dialog open.
  useEffect(() => {
    if (!overlay.open) {
      setMobilePreviewOpen(false);
      return;
    }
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

  const wasIndexing = useRef(false);
  useEffect(() => {
    if (wasIndexing.current && status?.ready) setRefreshSeq((n) => n + 1);
    wasIndexing.current = status?.indexing === true;
  }, [status]);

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

  // A fresh identity also covers A → B → A, reconnect and reopening with the same text.
  const request = useMemo(() => {
    void refreshSeq;
    if (!overlay.open || !connected || !trimmedQuery) return null;
    return resolveSearchQueryParams({
      query: trimmedQuery,
      projectFilter: effectiveProjectFilter,
      sessionId: effectiveSessionId,
      kindFilter,
      includeArchived,
      includeSubagents,
      limit,
    });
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
  ]);
  const [reply, setReply] = useState<{
    request: NonNullable<typeof request>;
    hits: readonly SearchHit[];
    hasMore: boolean;
    totalMs: number | null;
    error: string | null;
  } | null>(null);
  const current = reply?.request === request ? reply : null;
  const rawHits = current?.hits ?? EMPTY_RESULTS;
  const queryError = current?.error ?? null;
  const hasMore = current?.hasMore ?? false;
  const totalMs = current?.totalMs ?? null;
  const loading = request !== null && !current;
  const loadingSlow = useLasting(loading);
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      void onQuery(request, signal).then(
        (res) => {
          if (signal.aborted) return;
          setReply({ request, ...res, error: null });
          setSelectedIndex(0);
        },
        (error) => {
          if (signal.aborted) return;
          setReply({
            request,
            hits: [],
            hasMore: false,
            totalMs: null,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
    }, 100);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request, onQuery]);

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
    (timestamp: number): string => formatRelativeTime(timestamp, now),
    [formatRelativeTime, now],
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
    if (inSplit) onOpenInSplit(hit.sessionId, hit.turnId, expandTraces, hit.itemId);
    else onOpenSession(hit.sessionId, hit.turnId, expandTraces, hit.itemId);
    onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && query !== "") {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      setLimit(INITIAL_LIMIT);
      setMobilePreviewOpen(false);
      return;
    }
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      (event.key === "Home" && primaryModifier(event)) ||
      (event.key === "End" && primaryModifier(event))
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
      const inSplit = primaryModifier(event);
      if (!inSplit && (event.ctrlKey || event.metaKey)) return;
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
  const showListbox = trimmedQuery !== "" && queryError === null && (orderedHits.length > 0 || loading);
  const activeOptionId = showListbox && navigableCount > 0 ? `sokami-search-option-${clampedIndex}` : undefined;
  const hiddenOnlyArchived =
    trimmedQuery !== "" && !effectiveIncludeArchived && rawHits.length > 0 && enrichedHits.length === 0;

  const renderHitRow = (hit: EnrichedSearchHit, flatIndex: number, buttonClass: string, body: ReactNode) => {
    const selected = flatIndex === clampedIndex;
    return (
      <div
        key={`${hit.sessionId}:${hit.seq}:${hit.kind}`}
        data-search-index={flatIndex}
        className={cn(
          "group/hit flex items-start gap-2 rounded-xl px-2.5 py-2 transition-colors",
          selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/45",
        )}
      >
        <div
          id={`sokami-search-option-${flatIndex}`}
          role="option"
          tabIndex={-1}
          aria-selected={selected}
          onMouseEnter={() => setSelectedIndex(flatIndex)}
          onClick={() => openHit(hit, false)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              openHit(hit, primaryModifier(event));
            }
          }}
          className={cn("cursor-pointer", buttonClass)}
        >
          {body}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <span className="text-xs leading-5 text-muted-foreground tabular-nums">{formatAge(hit.createdAt)}</span>
          <IconActionButton
            tooltip={t("search.preview.show")}
            side="left"
            tabIndex={-1}
            size="icon-xs"
            className={cn(
              "text-muted-foreground transition-opacity hover:text-foreground md:hidden",
              selected
                ? "opacity-100"
                : "pointer-events-none opacity-0 group-hover/hit:pointer-events-auto group-hover/hit:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
            )}
            onClick={() => {
              setSelectedIndex(flatIndex);
              setMobilePreviewOpen(true);
            }}
          >
            <Eye className="size-3.5" />
          </IconActionButton>
          <IconActionButton
            tooltip={shortcutLabel(t("search.dialog.openInSplitTip"))}
            side="left"
            tabIndex={-1}
            size="icon-xs"
            className={cn(
              "text-muted-foreground transition-opacity hover:text-foreground",
              selected
                ? "opacity-100"
                : "pointer-events-none opacity-0 group-hover/hit:pointer-events-auto group-hover/hit:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
            )}
            onClick={() => openHit(hit, true)}
          >
            <Columns2 className="size-3.5" />
          </IconActionButton>
        </div>
      </div>
    );
  };

  const renderGroupedHitRow = (hit: EnrichedSearchHit, flatIndex: number) => {
    const roleLabel = roleLabelOf(hit.kind, t);
    const isTitleHit = hit.kind === "title";
    return renderHitRow(
      hit,
      flatIndex,
      "flex min-w-0 flex-1 items-start gap-2.5 text-left outline-none",
      <>
        {/* Clean fixed-width typographic role label (no bulky filled pill box) */}
        <span className="min-w-12 shrink-0 text-xs leading-5 font-normal text-muted-foreground">{roleLabel}</span>

        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {hit.isSubagent ||
          hit.matchMode === "session" ||
          (hit.kind === "tool_output" && hit.toolName !== undefined) ? (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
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

          <p className={cn("text-ui-sm text-foreground", isTitleHit ? "truncate" : "line-clamp-2")}>
            {renderSegments(hit.snippet)}
          </p>
        </div>
      </>,
    );
  };

  const renderFlatHitRow = (hit: EnrichedSearchHit, flatIndex: number) => {
    const roleLabel = roleLabelOf(hit.kind, t);
    const isTitleHit = hit.kind === "title";
    return renderHitRow(
      hit,
      flatIndex,
      "flex min-w-0 flex-1 flex-col gap-0.5 text-left outline-none",
      <>
        {/* Line 1: Session title + project context (strict single non-wrapping line) */}
        <div className="flex min-w-0 items-center gap-1.5">
          <MessageSquare className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 truncate text-xs font-normal text-foreground">
            {isTitleHit && !hit.isSubagent
              ? renderSegments(hit.snippet)
              : hit.groupSessionTitle || t("search.dialog.untitled")}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground" aria-hidden="true">
            ·
          </span>
          <span className="max-w-[110px] shrink-0 truncate text-xs text-muted-foreground">
            {hit.projectLabel ?? t("search.dialog.projectNone")}
          </span>
          {hit.archived ? (
            <Badge variant="outline" className="shrink-0 px-1.5 text-xs font-normal text-muted-foreground">
              {t("search.dialog.archivedBadge")}
            </Badge>
          ) : null}
        </div>

        {/* Line 2: Clean typographic role label + snippet */}
        <div className="flex items-start gap-2.5">
          <span className="min-w-12 shrink-0 text-xs leading-5 font-normal text-muted-foreground">{roleLabel}</span>
          {hit.isSubagent ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-xs leading-5 text-muted-foreground">
              <Bot className="size-3" aria-hidden="true" />
              <span>{hit.agentRole ?? t("search.dialog.subagentBadge")}</span>
            </span>
          ) : null}
          {!(isTitleHit && !hit.isSubagent) ? (
            <p className="min-w-0 flex-1 line-clamp-2 text-ui-sm text-foreground">{renderSegments(hit.snippet)}</p>
          ) : null}
        </div>
      </>,
    );
  };

  return (
    <Dialog
      open={overlay.open}
      onOpenChange={(nextOpen, eventDetails) => {
        if (!nextOpen) {
          if (eventDetails.reason === "escape-key") {
            const rawEvent = eventDetails.event as { isComposing?: boolean; keyCode?: number } | undefined;
            if (rawEvent?.isComposing === true || rawEvent?.keyCode === 229) {
              eventDetails.cancel();
              return;
            }
            if (query !== "") {
              eventDetails.cancel();
              setQuery("");
              setMobilePreviewOpen(false);
              setLimit(INITIAL_LIMIT);
              requestAnimationFrame(() => inputRef.current?.focus());
              return;
            }
          }
          onClose();
        }
      }}
    >
      <DialogContent
        data-sokami-overlay="top-level"
        onKeyDown={(event) => {
          if (primaryModifier(event) && !event.altKey && event.key.toLowerCase() === "a") {
            const target = event.target;
            const editable =
              target instanceof HTMLInputElement ||
              target instanceof HTMLTextAreaElement ||
              (target instanceof HTMLElement && target.isContentEditable);
            if (!editable) event.preventDefault();
          }
        }}
        className="top-[max(44px,8dvh)] flex max-h-[calc(100dvh-max(60px,12dvh))] w-[min(860px,calc(100vw-2rem))] max-w-none translate-y-0 flex-col gap-0 overflow-hidden bg-popover p-0 shadow-2xl sm:max-w-none"
      >
        <DialogTitle className="sr-only">{t("search.dialog.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("search.dialog.hint")}</DialogDescription>

        {/* Clean Spotlight-style Search Header */}
        <div className="flex h-12 shrink-0 items-center gap-1.5 border-b border-border px-2.5">
          <InputGroup className="h-9 flex-1 border-0 bg-transparent shadow-none hover:bg-transparent has-[[data-slot=input-group-control]:focus-visible]:border-transparent has-[[data-slot=input-group-control]:focus-visible]:ring-0">
            <InputGroupAddon align="inline-start" className="pr-1 text-muted-foreground">
              {loadingSlow ? (
                <Spinner className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              )}
            </InputGroupAddon>
            <InputGroupInput
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded={showListbox && navigableCount > 0}
              aria-autocomplete="list"
              {...(showListbox ? { "aria-controls": "sokami-search-listbox" } : {})}
              aria-activedescendant={activeOptionId}
              aria-label={t("search.dialog.title")}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setLimit(INITIAL_LIMIT);
                setMobilePreviewOpen(false);
              }}
              onKeyDown={handleKeyDown}
              placeholder={t("search.dialog.placeholder")}
              spellCheck={false}
              className="text-sm"
            />
            {query !== "" ? (
              <InputGroupAddon align="inline-end" className="pr-1">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <InputGroupButton
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label={t("search.dialog.clear")}
                        className="px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
                        onClick={() => {
                          setQuery("");
                          setLimit(INITIAL_LIMIT);
                          setMobilePreviewOpen(false);
                          inputRef.current?.focus();
                        }}
                      />
                    }
                  >
                    <span>{t("search.dialog.clearShort")}</span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={6}>
                    {t("search.dialog.clear")}
                  </TooltipContent>
                </Tooltip>
              </InputGroupAddon>
            ) : null}
          </InputGroup>

          {query !== "" ? <Separator orientation="vertical" className="mx-0.5 h-4 shrink-0 bg-border/75" /> : null}

          <Tooltip>
            <TooltipTrigger
              render={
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
                />
              }
            >
              <X className="size-4" />
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              {t("search.dialog.close")}
            </TooltipContent>
          </Tooltip>
        </div>

        {/* Clean Single-Row Search Filter Bar */}
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-3.5 py-2 text-xs">
          <Select
            value={effectiveProjectFilter}
            onValueChange={(next) => {
              if (typeof next === "string") {
                handleSelectProject(next as SearchProjectFilter);
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={t("search.dialog.projectFilterLabel")} className="max-w-44 text-xs">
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
                      <Badge variant="secondary" className="px-1.5 text-xs font-normal text-muted-foreground">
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

          <div className="max-w-full overflow-x-auto scroll-fade-x no-scrollbar">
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
              <ToggleGroupItem value="all" className="shrink-0 text-xs font-normal">
                {t("search.dialog.kindAll")}
              </ToggleGroupItem>
              <ToggleGroupItem value="user" className="shrink-0 text-xs font-normal">
                {t("search.dialog.kindUser")}
              </ToggleGroupItem>
              <ToggleGroupItem value="assistant" className="shrink-0 text-xs font-normal">
                {t("search.dialog.kindAssistant")}
              </ToggleGroupItem>
              <ToggleGroupItem value="title" className="shrink-0 text-xs font-normal">
                {t("search.dialog.kindTitle")}
              </ToggleGroupItem>
              <ToggleGroupItem value="tool_output" className="shrink-0 text-xs font-normal">
                {t("search.dialog.kindTool")}
              </ToggleGroupItem>
            </ToggleGroup>
          </div>

          <div className="ml-auto flex items-center gap-1.5">
            {selectedSession === undefined ? (
              <IconActionButton
                tooltip={groupBySession ? t("search.dialog.ungroupBySession") : t("search.dialog.groupBySession")}
                side="bottom"
                sideOffset={6}
                variant={groupBySession ? "secondary" : "ghost"}
                aria-pressed={groupBySession}
                className={cn(!groupBySession && "text-muted-foreground hover:text-foreground")}
                onClick={() => setGroupBySession((current) => !current)}
              >
                <Layers className="size-3.5" />
              </IconActionButton>
            ) : null}

            <Popover>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    size="sm"
                    variant={extraFilterCount > 0 ? "secondary" : "ghost"}
                    aria-label={t("search.dialog.moreFiltersLabel")}
                    className={cn(
                      "h-7 gap-1.5 px-2 text-xs font-normal",
                      extraFilterCount === 0 && "text-muted-foreground hover:text-foreground",
                    )}
                  />
                }
              >
                <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                <span>{t("search.dialog.moreFilters")}</span>
                {extraFilterCount > 0 ? (
                  <Badge variant="default" className="min-w-4 justify-center px-1.5 text-xs tabular-nums">
                    {extraFilterCount}
                  </Badge>
                ) : null}
              </PopoverTrigger>
              <PopoverContent align="end" sideOffset={6} className="w-72 p-3">
                <div className="flex flex-col gap-3">
                  <Field orientation="horizontal" className="items-start justify-between gap-3">
                    <FieldContent>
                      <FieldLabel htmlFor="search-opt-archived" className="cursor-pointer text-xs font-medium">
                        {t("search.dialog.includeArchivedFull")}
                      </FieldLabel>
                      <FieldDescription className="text-xs leading-snug">
                        {t("search.dialog.includeArchivedHint")}
                      </FieldDescription>
                    </FieldContent>
                    <Switch id="search-opt-archived" checked={includeArchived} onCheckedChange={setIncludeArchived} />
                  </Field>

                  <Field orientation="horizontal" className="items-start justify-between gap-3">
                    <FieldContent>
                      <FieldLabel htmlFor="search-opt-subagents" className="cursor-pointer text-xs font-medium">
                        {t("search.dialog.includeSubagentsFull")}
                      </FieldLabel>
                      <FieldDescription className="text-xs leading-snug">
                        {t("search.dialog.includeSubagentsHint")}
                      </FieldDescription>
                    </FieldContent>
                    <Switch
                      id="search-opt-subagents"
                      checked={includeSubagents}
                      onCheckedChange={(checked) => {
                        setIncludeSubagents(checked);
                        setLimit(INITIAL_LIMIT);
                      }}
                    />
                  </Field>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {/* Disconnected Banner */}
        {!connected ? (
          <Alert variant="warning" className="shrink-0 rounded-none border-x-0 border-t-0 py-2">
            <CircleAlert aria-hidden="true" />
            <AlertDescription className="text-xs">{t("search.dialog.disconnected")}</AlertDescription>
          </Alert>
        ) : null}

        {/* Body: Left Results/Empty-ScopePrompt + Context Preview (split on md+, toggleable on <md) */}
        <div className="flex h-[min(480px,calc(100dvh-11rem))] min-h-44 flex-1 overflow-hidden">
          <ScrollArea
            className={cn("min-h-0 min-w-0 flex-1", mobilePreviewOpen && activeHit !== undefined && "hidden md:flex")}
          >
            <div ref={listRef} className="px-2 py-1.5">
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
                          className="px-2 text-xs text-muted-foreground"
                          onClick={onClearRecentQueries}
                        >
                          {t("search.dialog.clearRecentSearches")}
                        </Button>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {overlay.recentQueries.map((item) => (
                          <ButtonGroup key={item}>
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              className="h-6 max-w-44 px-2 font-normal"
                              onClick={() => {
                                setQuery(item);
                                setLimit(INITIAL_LIMIT);
                                inputRef.current?.focus();
                              }}
                            >
                              <span className="truncate">{item}</span>
                            </Button>
                            <IconActionButton
                              tooltip={t("search.dialog.removeRecentSearch", { query: item })}
                              side="top"
                              variant="outline"
                              size="icon-xs"
                              wrapDisabledTooltip={false}
                              className="size-6 text-muted-foreground hover:text-foreground"
                              onClick={() => onRemoveRecentQuery(item)}
                            >
                              <X className="size-3" />
                            </IconActionButton>
                          </ButtonGroup>
                        ))}
                      </div>
                    </section>
                  ) : null}

                  <Empty className="min-h-48 flex-1 border-0">
                    <EmptyHeader>
                      <EmptyTitle className="text-sm text-foreground">{activeScopeHint}</EmptyTitle>
                      <EmptyDescription className="text-xs text-muted-foreground">
                        {t("search.dialog.scopeSubHint")}
                      </EmptyDescription>
                    </EmptyHeader>
                    {selectedSession !== undefined ? (
                      <EmptyContent>
                        <Button type="button" variant="secondary" size="sm" onClick={() => handleSelectSession(null)}>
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
                            <div className="sticky top-0 z-10 -mx-2 flex items-center justify-between gap-2 bg-popover/95 px-4 py-1.5 backdrop-blur-xs">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="min-w-0 truncate text-xs font-normal text-foreground">
                                  {group.sessionTitle || t("search.dialog.untitled")}
                                </span>
                                <span className="shrink-0 text-xs text-muted-foreground" aria-hidden="true">
                                  ·
                                </span>
                                <span className="max-w-[120px] shrink-0 truncate text-xs text-muted-foreground">
                                  {group.projectLabel ?? t("search.dialog.projectNone")}
                                </span>
                                {group.archived ? (
                                  <Badge
                                    variant="outline"
                                    className="shrink-0 gap-0.5 px-1.5 text-xs font-normal text-muted-foreground"
                                  >
                                    <Archive className="size-3" aria-hidden="true" />
                                    <span>{t("search.dialog.archivedBadge")}</span>
                                  </Badge>
                                ) : null}
                              </div>
                              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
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
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                onClick={() => handleExpandGroup(group.sessionId)}
                                className="mt-0.5 ml-10 gap-1 px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
                              >
                                <ChevronDown className="size-3" aria-hidden="true" />
                                <span>{t("search.dialog.expandMoreHits", { count: group.hiddenCount })}</span>
                              </Button>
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
          </ScrollArea>

          {activeHit !== undefined ? (
            <SearchPreviewPane
              hit={activeHit}
              t={t}
              mobileOpen={mobilePreviewOpen}
              onBack={() => {
                setMobilePreviewOpen(false);
                requestAnimationFrame(() => inputRef.current?.focus());
              }}
              onOpen={(hit) => openHit(hit, false)}
              onOpenInSplit={(hit) => openHit(hit, true)}
              onCopyExcerpt={onCopyExcerpt}
            />
          ) : null}
        </div>

        {/* Informative Footer Strip */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-3.5 py-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            {unavailable ? (
              t("search.dialog.unavailable")
            ) : status?.indexing ? (
              <>
                <Spinner className="size-3" />
                <span>{t("search.dialog.indexing")}</span>
              </>
            ) : status && !status.ready ? (
              t("search.dialog.incomplete")
            ) : totalMs !== null && trimmedQuery !== "" ? (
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
            ) : (
              t("search.dialog.statusSummary", {
                sessions: status.indexedSessions,
                docs: status.documentCount,
              })
            )}
          </span>
          <div className="hidden items-center gap-2.5 sm:flex">
            <span className="inline-flex items-center gap-1">
              <KbdGroup>
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd>
              </KbdGroup>
              <span>{t("search.dialog.navSelect")}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd>Enter</Kbd>
              <span>{t("search.dialog.navJump")}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <KbdGroup>
                <Kbd>{macKeyboard ? "Cmd" : "Ctrl"}</Kbd>
                <Kbd>Enter</Kbd>
              </KbdGroup>
              <span>{t("search.dialog.navSplit")}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd>Esc</Kbd>
              <span>{t("search.dialog.navClose")}</span>
            </span>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
