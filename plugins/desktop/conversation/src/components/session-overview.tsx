import { errorText, isDisconnected } from "../errors.ts";
// Multi-Session Overview card grid (`sessions.viewModeSource === "overview"`).

import type { ModelId, ProjectId, SessionId } from "@sokami/contracts";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@sokami/ui-desktop/components/alert-dialog";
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
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@sokami/ui-desktop/components/select";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Toggle } from "@sokami/ui-desktop/components/toggle";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  ArrowLeft,
  ArrowUpDown,
  CheckCheck,
  CircleAlert,
  Folder,
  FolderKanban,
  LayoutGrid,
  Plus,
  Search,
  Square,
  Tag,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { MainProps } from "../entries.ts";
import {
  activeRootSessions,
  collectSubagentStats,
  deriveOverviewCardStatus,
  filterAndSortOverviewSessions,
  groupOverviewByProject,
  isAttentionStatus,
  type OverviewCardStatus,
  type OverviewFilter,
  type OverviewProjectFilter,
  type OverviewSort,
  panePlacementOf,
  projectIdFromFilter,
  resolveOverviewModelName,
} from "../overview-helpers.ts";
import { projectLocation } from "../project-location.ts";
import { SessionOverviewCard } from "./session-overview-card.tsx";

/** Full-area Multi-Session Overview hub: filter, search, group, monitor, and manage active root sessions. */
export function SessionOverview({ main }: { main: MainProps }) {
  const { t } = main;
  const sessions = main.useSessions();
  const listState = main.useListState();
  const projects = main.useProjects();
  const providers = main.useProviders();
  const panes = main.usePanes();
  const connected = main.useConnection((c) => c.state === "connected");
  const canDelete = main.useDeleteCommand((cmd) => cmd.registered);
  const loadingSlow = useLasting(listState.status === "loading");

  const [filter, setFilter] = useState<OverviewFilter>("all");
  const [projectFilter, setProjectFilter] = useState<OverviewProjectFilter>("all");
  const [sort, setSort] = useState<OverviewSort>("smart");
  const [groupByProject, setGroupByProject] = useState(false);
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [confirmStopAll, setConfirmStopAll] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);
  const stopAllCancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  // `Esc` exits overview back to chat when focus is not inside an editable input or open overlay.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]') !== null) {
        return;
      }
      event.preventDefault();
      main.onExitOverview();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [main.onExitOverview]);

  const activeRoots = useMemo(() => activeRootSessions(sessions), [sessions]);
  const subagentStats = useMemo(() => collectSubagentStats(sessions), [sessions]);
  const unreadSet = useMemo(() => new Set<SessionId>(listState.unread), [listState.unread]);

  const statuses = useMemo(() => {
    const map = new Map<SessionId, OverviewCardStatus>();
    for (const session of activeRoots) {
      map.set(session.id, deriveOverviewCardStatus(session, unreadSet, subagentStats.get(session.id)));
    }
    return map;
  }, [activeRoots, unreadSet, subagentStats]);

  const projectsById = useMemo(() => {
    const map = new Map<ProjectId, (typeof projects)[number]>();
    for (const project of projects) map.set(project.id, project);
    return map;
  }, [projects]);

  const projectNames = useMemo(() => {
    const map = new Map<ProjectId, string>();
    for (const project of projects) map.set(project.id, project.name);
    return map;
  }, [projects]);

  const modelNames = useMemo(() => {
    const map = new Map<ModelId, string>();
    for (const session of activeRoots) {
      if (!map.has(session.modelId)) {
        const resolved = resolveOverviewModelName(session.modelId, providers);
        if (resolved !== "") map.set(session.modelId, resolved);
      }
    }
    return map;
  }, [activeRoots, providers]);

  const runningSessions = useMemo(
    () => activeRoots.filter((s) => statuses.get(s.id)?.kind === "running"),
    [activeRoots, statuses],
  );
  const attentionCount = useMemo(
    () =>
      activeRoots.filter((s) => {
        const status = statuses.get(s.id);
        return status !== undefined && isAttentionStatus(status);
      }).length,
    [activeRoots, statuses],
  );
  const pinnedCount = useMemo(() => activeRoots.filter((s) => s.pinned === true).length, [activeRoots]);
  const unreadCount = useMemo(
    () => activeRoots.filter((s) => statuses.get(s.id)?.unread === true).length,
    [activeRoots, statuses],
  );

  const hasRemovedProjects = useMemo(
    () => activeRoots.some((s) => s.projectId === null && s.removedProject !== null),
    [activeRoots],
  );
  const hasStandaloneSessions = useMemo(
    () => activeRoots.some((s) => s.projectId === null && s.removedProject === null),
    [activeRoots],
  );
  const allTags = useMemo(() => [...new Set(activeRoots.flatMap((s) => s.tags ?? []))].sort(), [activeRoots]);

  const effectiveFilter: OverviewFilter = filter === "attention" && attentionCount === 0 ? "all" : filter;
  const effectiveProjectFilter: OverviewProjectFilter =
    projectFilter.startsWith("project:") && !projects.some((p) => `project:${p.id}` === projectFilter)
      ? "all"
      : projectFilter === "removed" && !hasRemovedProjects
        ? "all"
        : projectFilter === "none" && !hasStandaloneSessions
          ? "all"
          : projectFilter;
  const effectiveTag = activeTag !== null && allTags.includes(activeTag) ? activeTag : null;

  const visible = useMemo(
    () =>
      filterAndSortOverviewSessions(activeRoots, {
        filter: effectiveFilter,
        projectFilter: effectiveProjectFilter,
        activeTag: effectiveTag,
        query,
        sort,
        statuses,
        projectNames,
        modelNames,
        untitledLabel: t("conversation.header.untitled"),
      }),
    [
      activeRoots,
      effectiveFilter,
      effectiveProjectFilter,
      effectiveTag,
      query,
      sort,
      statuses,
      projectNames,
      modelNames,
      t,
    ],
  );

  const grouped = useMemo(
    () => (groupByProject ? groupOverviewByProject(visible, projects) : null),
    [groupByProject, visible, projects],
  );

  const hasNarrowingFilters = effectiveProjectFilter !== "all" || effectiveTag !== null || query.trim() !== "";
  const resetFilters = (): void => {
    setFilter("all");
    setProjectFilter("all");
    setActiveTag(null);
    setQuery("");
  };

  const formatAge = (timestamp: number): string => main.formatRelativeTime(timestamp, now);
  const stoppingAllSlow = useLasting(stoppingAll);

  const handleNewSession = (): void => {
    const targetProject = projectIdFromFilter(effectiveProjectFilter, projects);
    if (targetProject === undefined) main.onNewSession();
    else main.onPickProject(targetProject);
  };

  const handleConfirmStopAll = async (): Promise<void> => {
    if (!connected || stoppingAll) return;
    setStoppingAll(true);
    try {
      const { results } = await main.onStopAllTurns();
      setConfirmStopAll(false);
      const stopped = results.filter((r) => r.state === "stopped").length;
      const failed = results.filter((r) => r.state === "failed" || r.state === "unconfirmed");
      if (failed.length) {
        toast.warning(t("conversation.overview.stoppedAllPartial", { stopped, failed: failed.length }), {
          description: failed.map((r) => [r.id, r.reason].join(" · ")).join("\n"),
        });
      } else if (stopped) {
        toast(t("conversation.overview.stoppedAllDone", { count: stopped }));
      } else toast(t("conversation.overview.noRunning"));
    } catch (error) {
      if (isDisconnected(error)) toast.warning(t("conversation.overview.stopDisconnected"));
      else toast.error(t("conversation.overview.stopAllFailed"), { description: errorText(error) });
    } finally {
      setStoppingAll(false);
    }
  };

  const selectedProjectLabel = (() => {
    if (effectiveProjectFilter === "all") return t("conversation.overview.projectAll");
    if (effectiveProjectFilter === "removed") return t("conversation.overview.projectRemoved");
    if (effectiveProjectFilter === "none") return t("conversation.overview.projectNone");
    const id = effectiveProjectFilter.slice("project:".length) as ProjectId;
    return projectNames.get(id) ?? t("conversation.overview.projectAll");
  })();

  const sortLabel =
    sort === "smart"
      ? t("conversation.overview.sortSmart")
      : sort === "recent"
        ? t("conversation.overview.sortRecent")
        : t("conversation.overview.sortCreated");

  const summaryParts: string[] = [t("conversation.overview.summaryTotal", { count: activeRoots.length })];
  if (runningSessions.length > 0) {
    summaryParts.push(t("conversation.overview.summaryRunning", { count: runningSessions.length }));
  }
  if (unreadCount > 0) {
    summaryParts.push(t("conversation.overview.summaryUnread", { count: unreadCount }));
  }

  const renderCard = (session: SessionSummary) => {
    const status =
      statuses.get(session.id) ?? deriveOverviewCardStatus(session, unreadSet, subagentStats.get(session.id));
    const location = projectLocation(session, (id) => projectsById.get(id));
    return (
      <SessionOverviewCard
        key={session.id}
        session={session}
        status={status}
        location={location}
        placement={panePlacementOf(session.id, panes)}
        subagents={subagentStats.get(session.id)}
        modelName={modelNames.get(session.modelId) ?? ""}
        ageLabel={formatAge(session.lastActivityAt)}
        activeTag={effectiveTag}
        connected={connected}
        canDelete={canDelete}
        hideProject={groupByProject && location.kind !== "removed"}
        t={t}
        onOpen={main.onOpenSession}
        onOpenInSplit={main.onOpenInSplit}
        onMarkRead={main.onMarkRead}
        onTogglePin={main.onTogglePin}
        onSubmitRename={main.onSubmitRename}
        onEditTags={main.onEditTags}
        onExportMarkdown={main.onExportMarkdown}
        onToggleArchive={main.onToggleArchive}
        onDelete={main.onDelete}
        onStopTurn={main.onStopTurn}
        onSelectTag={(tag) => setActiveTag((current) => (current === tag ? null : tag))}
      />
    );
  };

  const renderEmptyMessage = (): string => {
    if (hasNarrowingFilters) return t("conversation.overview.emptyMatch");
    switch (effectiveFilter) {
      case "running":
        return t("conversation.overview.emptyRunning");
      case "attention":
        return t("conversation.overview.emptyAttention");
      case "pinned":
        return t("conversation.overview.emptyPinned");
      case "unread":
        return t("conversation.overview.emptyUnread");
      default:
        return t("conversation.overview.emptyMatch");
    }
  };

  const showProjectSelect = projects.length > 0 || hasRemovedProjects;

  return (
    <div className="flex size-full min-h-0 flex-col overflow-hidden">
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          <LayoutGrid className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h1 className="truncate text-sm font-normal text-foreground">{t("conversation.overview.title")}</h1>
          {listState.status === "ready" ? (
            <span className="hidden truncate text-xs text-muted-foreground tabular-nums sm:inline">
              · {summaryParts.join(" · ")}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground hover:text-foreground"
                  onClick={main.onExitOverview}
                >
                  <ArrowLeft className="size-3.5" />
                  <span>{t("conversation.overview.backToChat")}</span>
                </Button>
              }
            />
            <TooltipContent side="bottom" sideOffset={6}>
              {t("conversation.overview.backToChatTip")}
            </TooltipContent>
          </Tooltip>

          <Button type="button" size="sm" onClick={handleNewSession}>
            <Plus className="size-3.5" />
            <span>{t("conversation.overview.newSession")}</span>
          </Button>

          <div data-slot="main-actions" className="ml-1 flex h-full shrink-0 items-center gap-1 text-muted-foreground">
            {main.renderSlot("workbench.main.actions", { group: "window" })}
          </div>
        </div>
      </header>

      {listState.status === "ready" ? (
        <div className="flex shrink-0 flex-col gap-2 border-b border-border bg-muted/20 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="max-w-full overflow-x-auto scroll-fade-x no-scrollbar">
              <ToggleGroup
                variant="outline"
                size="sm"
                spacing={0}
                aria-label={t("conversation.overview.title")}
                value={[effectiveFilter]}
                onValueChange={(value) => {
                  const next = value[0];
                  if (
                    next === "all" ||
                    next === "running" ||
                    next === "attention" ||
                    next === "pinned" ||
                    next === "unread"
                  ) {
                    setFilter(next);
                  }
                }}
              >
                <ToggleGroupItem value="all" className="shrink-0 text-xs font-normal tabular-nums">
                  {t("conversation.overview.filterAll", { count: activeRoots.length })}
                </ToggleGroupItem>
                <ToggleGroupItem value="running" className="shrink-0 text-xs font-normal tabular-nums">
                  {t("conversation.overview.filterRunning", { count: runningSessions.length })}
                </ToggleGroupItem>
                {attentionCount > 0 ? (
                  <ToggleGroupItem value="attention" className="shrink-0 text-xs font-normal tabular-nums">
                    {t("conversation.overview.filterAttention", { count: attentionCount })}
                  </ToggleGroupItem>
                ) : null}
                <ToggleGroupItem value="pinned" className="shrink-0 text-xs font-normal tabular-nums">
                  {t("conversation.overview.filterPinned", { count: pinnedCount })}
                </ToggleGroupItem>
                <ToggleGroupItem value="unread" className="shrink-0 text-xs font-normal tabular-nums">
                  {t("conversation.overview.filterUnread", { count: unreadCount })}
                </ToggleGroupItem>
              </ToggleGroup>
            </div>

            <InputGroup surface="background" className="h-7 w-full min-w-36 sm:w-auto sm:max-w-56 sm:flex-1">
              <InputGroupAddon align="inline-start" className="pr-0 text-muted-foreground">
                <Search className="size-3.5" aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                value={query}
                placeholder={t("conversation.overview.searchPlaceholder")}
                aria-label={t("conversation.overview.searchPlaceholder")}
                spellCheck={false}
                className="text-xs"
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Escape" && query !== "") {
                    event.preventDefault();
                    event.stopPropagation();
                    setQuery("");
                  }
                }}
              />
              {query === "" ? null : (
                <InputGroupAddon align="inline-end" className="pr-1">
                  <InputGroupButton
                    size="icon-xs"
                    aria-label={t("conversation.overview.clearSearch")}
                    onClick={() => setQuery("")}
                  >
                    <X />
                  </InputGroupButton>
                </InputGroupAddon>
              )}
            </InputGroup>

            {showProjectSelect ? (
              <Select
                value={effectiveProjectFilter}
                onValueChange={(next) => {
                  if (typeof next === "string") setProjectFilter(next as OverviewProjectFilter);
                }}
              >
                <SelectTrigger
                  size="sm"
                  surface="background"
                  aria-label={t("conversation.overview.projectFilterLabel")}
                  className="max-w-44 text-xs"
                >
                  <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <SelectValue>{selectedProjectLabel}</SelectValue>
                </SelectTrigger>
                <SelectContent
                  align="start"
                  alignItemWithTrigger={false}
                  aria-label={t("conversation.overview.projectFilterLabel")}
                  className="min-w-44"
                >
                  <SelectItem value="all">{t("conversation.overview.projectAll")}</SelectItem>
                  {projects.length > 0 ? <SelectSeparator /> : null}
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={`project:${project.id}`}>
                      {project.name}
                    </SelectItem>
                  ))}
                  {hasRemovedProjects || hasStandaloneSessions ? <SelectSeparator /> : null}
                  {hasRemovedProjects ? (
                    <SelectItem value="removed">{t("conversation.overview.projectRemoved")}</SelectItem>
                  ) : null}
                  {hasStandaloneSessions ? (
                    <SelectItem value="none">{t("conversation.overview.projectNone")}</SelectItem>
                  ) : null}
                </SelectContent>
              </Select>
            ) : null}

            <Select
              value={sort}
              onValueChange={(next) => {
                if (next === "smart" || next === "recent" || next === "created") setSort(next);
              }}
            >
              <SelectTrigger
                size="sm"
                surface="background"
                aria-label={t("conversation.overview.sortLabel")}
                className="text-xs"
              >
                <ArrowUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <SelectValue>{sortLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent
                align="start"
                alignItemWithTrigger={false}
                aria-label={t("conversation.overview.sortLabel")}
              >
                <SelectItem value="smart">{t("conversation.overview.sortSmart")}</SelectItem>
                <SelectItem value="recent">{t("conversation.overview.sortRecent")}</SelectItem>
                <SelectItem value="created">{t("conversation.overview.sortCreated")}</SelectItem>
              </SelectContent>
            </Select>

            <IconActionButton
              tooltip={
                groupByProject ? t("conversation.overview.ungroupByProject") : t("conversation.overview.groupByProject")
              }
              side="bottom"
              sideOffset={6}
              variant={groupByProject ? "secondary" : "ghost"}
              aria-pressed={groupByProject}
              className={cn(!groupByProject && "text-muted-foreground hover:text-foreground")}
              onClick={() => setGroupByProject((current) => !current)}
            >
              <FolderKanban className="size-3.5" />
            </IconActionButton>

            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              {unreadCount > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs text-muted-foreground hover:text-foreground"
                  onClick={main.onMarkAllRead}
                >
                  <CheckCheck className="size-3.5" />
                  <span>{t("conversation.overview.markAllRead")}</span>
                </Button>
              ) : null}
              <Tooltip disabled={connected}>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    type="button"
                    variant={runningSessions.length ? "destructive" : "outline"}
                    size="sm"
                    disabled={!connected || stoppingAll}
                    focusableWhenDisabled={!connected}
                    className="h-7 text-xs"
                    onClick={() => setConfirmStopAll(true)}
                  >
                    <Square className="size-3" />
                    <span>{t("conversation.overview.stopAll")}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t("conversation.header.disconnected")}</TooltipContent>
              </Tooltip>
            </div>
          </div>

          {allTags.length > 0 ? (
            <fieldset
              className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0 text-xs"
              aria-label={t("conversation.overview.tagsLabel")}
            >
              <Tag className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              {allTags.map((tag) => {
                const selected = effectiveTag === tag;
                return (
                  <Toggle
                    key={tag}
                    variant="outline"
                    size="xs"
                    pressed={selected}
                    onPressedChange={() => setActiveTag((current) => (current === tag ? null : tag))}
                    className={cn(
                      "rounded-full px-2.5 text-xs font-normal",
                      !selected && "bg-background text-muted-foreground hover:text-foreground",
                    )}
                  >
                    #{tag}
                  </Toggle>
                );
              })}
              {effectiveTag !== null ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="px-2 text-xs text-muted-foreground"
                  onClick={() => setActiveTag(null)}
                >
                  {t("conversation.overview.clearTag")}
                </Button>
              ) : null}
            </fieldset>
          ) : null}
        </div>
      ) : null}

      <ScrollArea className="min-h-0 flex-1">
        <div className="p-4 sm:p-6">
          {listState.status === "loading" ? (
            loadingSlow ? (
              <div
                role="status"
                className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground"
              >
                <Spinner />
                <span>{t("conversation.overview.loading")}</span>
              </div>
            ) : null
          ) : listState.status === "error" ? (
            <div className="mx-auto max-w-xl">
              <Alert variant="destructive">
                <CircleAlert aria-hidden="true" />
                <AlertTitle>{t("conversation.overview.loadFailed")}</AlertTitle>
                {listState.error === null ? null : (
                  <AlertDescription>
                    <Details text={listState.error.message} />
                  </AlertDescription>
                )}
                <AlertAction>
                  <Button type="button" variant="outline" size="sm" onClick={main.onReloadSessions}>
                    {t("conversation.overview.retryLoad")}
                  </Button>
                </AlertAction>
              </Alert>
            </div>
          ) : activeRoots.length === 0 ? (
            <Empty className="min-h-60 rounded-2xl bg-secondary/30 ring-1 ring-foreground/6 dark:bg-card/55 dark:ring-foreground/7">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <LayoutGrid className="size-4" />
                </EmptyMedia>
                <EmptyTitle>{t("conversation.overview.emptyAllTitle")}</EmptyTitle>
                <EmptyDescription>{t("conversation.overview.emptyAllDescription")}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button type="button" size="sm" onClick={main.onNewSession}>
                  <Plus className="size-3.5" />
                  {t("conversation.overview.newSession")}
                </Button>
              </EmptyContent>
            </Empty>
          ) : visible.length === 0 ? (
            <Empty className="min-h-48 rounded-2xl bg-secondary/30 ring-1 ring-foreground/6 dark:bg-card/55 dark:ring-foreground/7">
              <EmptyHeader>
                <EmptyDescription>{renderEmptyMessage()}</EmptyDescription>
              </EmptyHeader>
              {hasNarrowingFilters || effectiveFilter !== "all" ? (
                <EmptyContent>
                  <Button type="button" variant="secondary" size="sm" onClick={resetFilters}>
                    {t("conversation.overview.clearFilters")}
                  </Button>
                </EmptyContent>
              ) : null}
            </Empty>
          ) : grouped !== null ? (
            <div className="flex flex-col gap-6">
              {grouped.map((group) => (
                <section key={group.key} className="flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <h2 className="truncate text-xs font-medium text-muted-foreground">
                        {group.kind === "project"
                          ? group.project.name
                          : group.kind === "removed"
                            ? t("conversation.overview.projectRemoved")
                            : t("conversation.overview.projectNone")}
                      </h2>
                      <Badge variant="secondary" className="px-1.5 font-normal tabular-nums">
                        {group.sessions.length}
                      </Badge>
                    </div>
                    {group.kind === "project" ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="text-muted-foreground hover:text-foreground"
                        onClick={() => main.onPickProject(group.project.id)}
                      >
                        <Plus className="size-3" />
                        <span>{t("conversation.overview.newSessionInProject")}</span>
                      </Button>
                    ) : null}
                  </div>
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">
                    {group.sessions.map(renderCard)}
                  </div>
                </section>
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">{visible.map(renderCard)}</div>
          )}
        </div>
      </ScrollArea>

      <AlertDialog
        open={confirmStopAll}
        onOpenChange={(open) => {
          if (!open && !stoppingAll) setConfirmStopAll(false);
        }}
      >
        <AlertDialogContent initialFocus={stopAllCancelRef}>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("conversation.overview.stopAllTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("conversation.overview.stopAllDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={stopAllCancelRef} disabled={stoppingAll}>
              {t("conversation.overview.stopAllCancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive-solid"
              disabled={stoppingAll || !connected}
              onClick={() => void handleConfirmStopAll()}
            >
              {stoppingAllSlow ? <Spinner /> : null}
              {stoppingAll ? t("conversation.overview.stoppingAll") : t("conversation.overview.stopAllConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
