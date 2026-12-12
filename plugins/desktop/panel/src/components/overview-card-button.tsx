// Floating Overview Card trigger & popover mounted in `workbench.main.actions`:
// combines quick workbench launchers, live Git/diagnostics status, subagent activity, and skills/MCP shortcuts.

import { Button } from "@sokami/ui-desktop/components/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@sokami/ui-desktop/components/popover";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { SubagentOrb } from "@sokami/ui-desktop/composed/subagent-orb";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  AppWindow,
  Bot,
  ChevronRight,
  CircleAlert,
  FileCode2,
  FileText,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Globe,
  Layers,
  LayoutList,
  type LucideIcon,
  PanelRight,
  Plug,
  Sparkles,
  SquareTerminal,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OverviewCardProps } from "../entries.ts";
import { summarizeSubagents } from "../overview-data.ts";
import type { PanelIconName, StoredPanelKindDefinition } from "../types.ts";

const PANEL_ICONS: Record<PanelIconName, LucideIcon> = {
  AlertTriangle,
  AppWindow,
  Bot,
  FileCode2,
  FileText,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Globe,
  Layers,
  PanelRight,
  SquareTerminal,
  Users,
};

/** Renders the floating Overview Card toggle button and anchored popover in the conversation header. */
export function OverviewCardButton({
  group,
  t,
  useScope,
  useKinds,
  useOverview,
  onOpenChange,
  onLaunch,
  onOpenSession,
  onOpenSettingsPage,
}: OverviewCardProps) {
  const [open, setOpen] = useState(false);
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const openRef = useRef(false);
  openRef.current = open;
  const scope = useScope();
  const kinds = useKinds();
  const overview = useOverview();

  // Release background full-refresh mode if the session view unmounts while the popover is open.
  useEffect(() => {
    return () => {
      if (openRef.current) onOpenChange(false);
    };
  }, [onOpenChange]);

  const bindTrigger = useCallback((node: HTMLButtonElement | null) => {
    setAnchorEl(node?.closest<HTMLElement>('[data-slot="main-actions"]') ?? null);
  }, []);

  const enabledLaunchers = useMemo(
    () =>
      kinds
        .filter(
          (
            def,
          ): def is StoredPanelKindDefinition & {
            readonly launcher: NonNullable<StoredPanelKindDefinition["launcher"]>;
          } => def.launcher !== undefined && def.kind !== "subagents.panel" && (def.launcher.enabled?.(scope) ?? true),
        )
        .sort((a, b) => a.launcher.order - b.launcher.order),
    [kinds, scope],
  );
  const subagentsLauncher = useMemo(
    () =>
      kinds.find(
        (
          def,
        ): def is StoredPanelKindDefinition & {
          readonly launcher: NonNullable<StoredPanelKindDefinition["launcher"]>;
        } => def.kind === "subagents.panel" && def.launcher !== undefined && (def.launcher.enabled?.(scope) ?? true),
      ),
    [kinds, scope],
  );

  const activity = useMemo(() => summarizeSubagents(overview.subagents), [overview.subagents]);

  if (group === "window") return null;

  const hasActivity = activity.running > 0 || activity.waiting > 0;
  const waiting = activity.waiting ? t("panel.overview.subagentsWaiting", { count: activity.waiting }) : "";
  const running = activity.running ? t("panel.overview.subagentsRunning", { count: activity.running }) : "";
  const title = [t("panel.overview.button"), waiting, running].filter(Boolean).join(" · ");
  const summary = (
    <>
      <span className="inline-flex items-center gap-1.5 text-ui-sm font-medium">
        {t("panel.overview.subagentsSection")}
        {overview.subagents.length ? (
          <span className="text-xs font-normal text-muted-foreground tabular-nums">{overview.subagents.length}</span>
        ) : null}
      </span>
      <span className="ml-auto inline-flex flex-wrap items-center justify-end gap-x-2 text-xs font-normal tabular-nums">
        {waiting ? <span className="text-warning">{waiting}</span> : null}
        {running ? <span className="text-muted-foreground">{running}</span> : null}
      </span>
      {subagentsLauncher ? (
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      ) : null}
    </>
  );
  const handleOpenChange = (next: boolean): void => {
    setOpen(next);
    onOpenChange(next);
  };

  const renderLauncherMeta = (kind: string) => {
    if (kind === "git.panel" && overview.git !== null) {
      return (
        <span className="ml-auto inline-flex max-w-[65%] shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="truncate font-mono" title={overview.git.branch}>
            {overview.git.branch}
          </span>
          {overview.git.dirtyCount > 0 ? (
            <span className="shrink-0 tabular-nums text-foreground">
              {t("panel.overview.gitChanges", { count: overview.git.dirtyCount })}
            </span>
          ) : null}
        </span>
      );
    }
    if (kind === "diagnostics.problems" && overview.diagnostics !== null) {
      const { errorCount, warningCount } = overview.diagnostics;
      if (errorCount === 0 && warningCount === 0) return null;
      return (
        <span className="ml-auto inline-flex shrink-0 items-center gap-2 text-xs tabular-nums">
          {errorCount > 0 ? (
            <span className="text-destructive">{t("panel.overview.errors", { count: errorCount })}</span>
          ) : null}
          {warningCount > 0 ? (
            <span className="text-warning">{t("panel.overview.warnings", { count: warningCount })}</span>
          ) : null}
        </span>
      );
    }
    return null;
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Tooltip open={open ? false : undefined}>
        <PopoverTrigger
          render={
            <TooltipTrigger
              render={
                <Button
                  ref={bindTrigger}
                  id="sokami-overview-card-toggle"
                  variant={open ? "secondary" : "ghost"}
                  size="icon-sm"
                  aria-label={title}
                  className={cn(
                    "relative shrink-0",
                    open ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                  )}
                />
              }
            />
          }
        >
          <LayoutList />
          {hasActivity ? (
            <span
              aria-hidden="true"
              className={cn(
                "absolute top-1.5 right-1.5 size-1.5 rounded-full",
                activity.waiting ? "bg-warning" : "bg-primary",
              )}
            />
          ) : null}
        </PopoverTrigger>
        <TooltipContent side="bottom" sideOffset={6}>
          {title}
        </TooltipContent>
      </Tooltip>

      <PopoverContent
        anchor={anchorEl ?? undefined}
        align="end"
        side="bottom"
        sideOffset={10}
        className="w-[328px] max-w-[var(--available-width)] gap-0 overflow-hidden rounded-2xl p-0"
      >
        <ScrollArea className="max-h-[min(78dvh,600px)]">
          {/* Section 1: Overview & Quick Workbench Launchers */}
          <div className="px-1.5 pt-2 pb-1.5">
            <div className="flex items-center justify-between gap-2 px-2 py-1.5">
              <PopoverTitle className="shrink-0 text-sm font-semibold">{t("panel.overview.title")}</PopoverTitle>
              {scope.projectName !== null ? (
                <span className="min-w-0 truncate text-xs text-muted-foreground" title={scope.projectName}>
                  {scope.projectName}
                </span>
              ) : null}
            </div>

            <div className="flex flex-col gap-px">
              {enabledLaunchers.map((def) => {
                const Icon = PANEL_ICONS[def.icon];
                return (
                  <Button
                    key={def.launcher.id}
                    type="button"
                    variant="ghost"
                    className="h-8 w-full justify-start gap-2 rounded-md px-2 text-left text-ui-sm font-normal text-foreground"
                    onClick={() => {
                      onLaunch(def, scope);
                      handleOpenChange(false);
                    }}
                  >
                    <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 truncate">{def.launcher.label()}</span>
                    {renderLauncherMeta(def.kind)}
                  </Button>
                );
              })}
            </div>
          </div>

          {/* Section 2: Subagents */}
          <Separator />
          <div className="px-1.5 py-2">
            {subagentsLauncher !== undefined ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-auto min-h-8 w-full justify-between gap-2 rounded-md px-2 text-left"
                onClick={() => {
                  onLaunch(subagentsLauncher, scope);
                  handleOpenChange(false);
                }}
              >
                {summary}
              </Button>
            ) : (
              <div className="flex items-center justify-between gap-2 px-2 py-1">{summary}</div>
            )}

            {activity.visible.length > 0 ? (
              <div className="mt-1 flex flex-col gap-px">
                {activity.visible.map((sub) => (
                  <Tooltip key={sub.sessionId}>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7.5 w-full justify-start gap-2 rounded-lg px-2 text-left text-xs font-normal text-foreground"
                          onClick={() => {
                            onOpenSession(sub.sessionId);
                            handleOpenChange(false);
                          }}
                        />
                      }
                    >
                      {sub.status === "running" ? (
                        <Spinner className="size-3 shrink-0 text-primary" />
                      ) : sub.status === "awaiting_approval" ? (
                        <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />
                      ) : sub.status === "failed" ? (
                        <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
                      ) : (
                        <SubagentOrb seed={sub.sessionId} className="size-3.5 shrink-0" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{sub.role || sub.title}</span>
                      <span
                        className={cn(
                          "shrink-0 text-xs",
                          sub.status === "awaiting_approval"
                            ? "text-warning"
                            : sub.status === "failed"
                              ? "text-destructive"
                              : "text-muted-foreground",
                        )}
                      >
                        {t(`panel.overview.subagentStatus.${sub.status}`)}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="left" className="max-w-xs">
                      {sub.title || sub.role}
                    </TooltipContent>
                  </Tooltip>
                ))}
                {activity.hidden > 0 ? (
                  subagentsLauncher !== undefined ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 w-full justify-between rounded-lg px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        onLaunch(subagentsLauncher, scope);
                        handleOpenChange(false);
                      }}
                    >
                      <span>{t("panel.overview.subagentsMore", { count: activity.hidden })}</span>
                      <ChevronRight className="size-3.5" aria-hidden="true" />
                    </Button>
                  ) : (
                    <div className="px-2 py-1 text-xs text-muted-foreground">
                      {t("panel.overview.subagentsMore", { count: activity.hidden })}
                    </div>
                  )
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Section 3: Sources & Extensions (Skills, MCP) */}
          <Separator />
          <div className="px-1.5 py-2">
            <div className="px-2 pb-1 text-xs font-medium text-muted-foreground">
              {t("panel.overview.sourcesSection")}
            </div>
            <div className="flex flex-col gap-px">
              <Button
                type="button"
                variant="ghost"
                className="h-7 w-full justify-start gap-2 rounded-md px-2 text-left text-xs font-normal text-foreground"
                onClick={() => {
                  onOpenSettingsPage("skills");
                  handleOpenChange(false);
                }}
              >
                <Sparkles className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{t("panel.overview.skills")}</span>
                {overview.skills !== null ? (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {t("panel.overview.skillsCount", { count: overview.skills.enabled })}
                  </span>
                ) : null}
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              </Button>

              <Button
                type="button"
                variant="ghost"
                className="h-7 w-full justify-start gap-2 rounded-md px-2 text-left text-xs font-normal text-foreground"
                onClick={() => {
                  onOpenSettingsPage("mcp");
                  handleOpenChange(false);
                }}
              >
                <Plug className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{t("panel.overview.mcp")}</span>
                {overview.mcp !== null ? (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {overview.mcp.totalServers > 0
                      ? t("panel.overview.mcpConnected", {
                          connected: overview.mcp.connectedServers,
                          total: overview.mcp.totalServers,
                        })
                      : t("panel.overview.mcpEmpty")}
                  </span>
                ) : null}
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              </Button>
            </div>
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
}
