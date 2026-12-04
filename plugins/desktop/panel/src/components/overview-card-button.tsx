// Floating Overview Card trigger & popover mounted in `workbench.main.actions`:
// combines quick workbench launchers, live Git/diagnostics status, subagent activity, and skills/MCP shortcuts.

import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@sokami/ui-desktop/components/popover";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { SubagentOrb } from "@sokami/ui-desktop/composed/subagent-orb";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  Bot,
  ChevronRight,
  CircleAlert,
  FileCode2,
  FileText,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Layers,
  LayoutList,
  type LucideIcon,
  PanelRight,
  Plug,
  Sparkles,
  SquareTerminal,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OverviewCardProps } from "../entries.ts";
import type { PanelIconName, StoredPanelKindDefinition } from "../types.ts";

const PANEL_ICONS: Record<PanelIconName, LucideIcon> = {
  AlertTriangle,
  Bot,
  FileCode2,
  FileText,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Layers,
  PanelRight,
  SquareTerminal,
};

const MAX_SUBAGENTS = 4;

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

  const runningSubagents = useMemo(
    () => overview.subagents.filter((sub) => sub.status === "running" || sub.status === "awaiting_approval"),
    [overview.subagents],
  );

  if (group === "window") return null;

  const hasActivity = runningSubagents.length > 0;
  const handleOpenChange = (next: boolean): void => {
    setOpen(next);
    onOpenChange(next);
  };

  const renderLauncherMeta = (kind: string) => {
    if (kind === "git.panel" && overview.git !== null) {
      return (
        <span className="ml-auto inline-flex max-w-[116px] shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="truncate font-mono">{overview.git.branch}</span>
          {overview.git.dirtyCount > 0 ? (
            <Badge variant="secondary" className="px-1.5 font-mono tabular-nums">
              {overview.git.dirtyCount}
            </Badge>
          ) : null}
        </span>
      );
    }
    if (kind === "diagnostics.problems" && overview.diagnostics !== null) {
      const { errorCount, warningCount } = overview.diagnostics;
      if (errorCount === 0 && warningCount === 0) return null;
      return (
        <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
          {errorCount > 0 ? <span className="text-destructive">{errorCount}</span> : null}
          {warningCount > 0 ? <span className="text-warning">{warningCount}</span> : null}
        </span>
      );
    }
    return null;
  };

  const visibleSubagents = overview.subagents.slice(0, MAX_SUBAGENTS);
  const hiddenSubagentCount = Math.max(0, overview.subagents.length - MAX_SUBAGENTS);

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
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("panel.overview.button")}
                  className={cn(
                    "relative shrink-0 text-muted-foreground hover:text-foreground",
                    open && "bg-accent text-foreground hover:bg-accent!",
                  )}
                />
              }
            />
          }
        >
          <LayoutList />
          {hasActivity ? (
            <span aria-hidden="true" className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary" />
          ) : null}
        </PopoverTrigger>
        <TooltipContent side="bottom" sideOffset={6}>
          {t("panel.overview.button")}
        </TooltipContent>
      </Tooltip>

      <PopoverContent
        anchor={anchorEl ?? undefined}
        align="end"
        side="bottom"
        sideOffset={10}
        className="w-[292px] gap-0 overflow-hidden p-0"
      >
        <div className="max-h-[min(72vh,520px)] overflow-y-auto">
          {/* Section 1: Overview & Quick Workbench Launchers */}
          <div className="px-1.5 pt-2 pb-1.5">
            <div className="flex items-center justify-between gap-2 px-2 pb-1">
              <span className="text-xs font-medium text-muted-foreground">{t("panel.overview.title")}</span>
              {scope.projectName !== null ? (
                <span className="inline-flex max-w-[180px] items-center gap-1 truncate text-xs text-muted-foreground">
                  {overview.git !== null ? <GitBranch className="size-3 shrink-0" aria-hidden="true" /> : null}
                  <span className="truncate">
                    {overview.git !== null ? `${scope.projectName} · ${overview.git.branch}` : scope.projectName}
                  </span>
                </span>
              ) : null}
            </div>

            <div className="flex flex-col gap-0.5">
              {enabledLaunchers.map((def) => {
                const Icon = PANEL_ICONS[def.icon];
                return (
                  <button
                    key={def.launcher.id}
                    type="button"
                    className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-foreground/90 transition-colors outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      onLaunch(def, scope);
                      handleOpenChange(false);
                    }}
                  >
                    <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 truncate">{def.launcher.label()}</span>
                    {renderLauncherMeta(def.kind)}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Section 2: Subagents */}
          <Separator />
          <div className="px-1.5 py-2">
            {subagentsLauncher !== undefined ? (
              <button
                type="button"
                className="flex h-7 w-full items-center justify-between gap-2 rounded-lg px-2 text-left transition-colors outline-none hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  onLaunch(subagentsLauncher, scope);
                  handleOpenChange(false);
                }}
              >
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <span>{t("panel.overview.subagentsSection")}</span>
                  <Badge variant="secondary" className="px-1.5 font-mono tabular-nums">
                    {overview.subagents.length}
                  </Badge>
                </span>
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                  {runningSubagents.length > 0 ? (
                    <span className="inline-flex items-center gap-1 text-primary">
                      <Spinner className="size-2.5" />
                      <span>{t("panel.overview.subagentsRunning", { count: runningSubagents.length })}</span>
                    </span>
                  ) : null}
                  <ChevronRight className="size-3.5 opacity-60" aria-hidden="true" />
                </span>
              </button>
            ) : (
              <div className="flex items-center justify-between gap-2 px-2 py-0.5">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <span>{t("panel.overview.subagentsSection")}</span>
                  <Badge variant="secondary" className="px-1.5 font-mono tabular-nums">
                    {overview.subagents.length}
                  </Badge>
                </span>
                {runningSubagents.length > 0 ? (
                  <span className="inline-flex items-center gap-1 text-xs text-primary">
                    <Spinner className="size-2.5" />
                    <span>{t("panel.overview.subagentsRunning", { count: runningSubagents.length })}</span>
                  </span>
                ) : null}
              </div>
            )}

            {visibleSubagents.length > 0 ? (
              <div className="mt-1 flex flex-col gap-0.5">
                {visibleSubagents.map((sub) => (
                  <Tooltip key={sub.sessionId}>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          className="flex h-7.5 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-foreground/90 transition-colors outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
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
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {t(`panel.overview.subagentStatus.${sub.status}`)}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="left" className="max-w-xs">
                      {sub.title || sub.role}
                    </TooltipContent>
                  </Tooltip>
                ))}
                {hiddenSubagentCount > 0 ? (
                  subagentsLauncher !== undefined ? (
                    <button
                      type="button"
                      className="flex h-7 w-full items-center justify-between rounded-lg px-2 text-xs text-muted-foreground transition-colors outline-none hover:bg-accent/70 hover:text-foreground"
                      onClick={() => {
                        onLaunch(subagentsLauncher, scope);
                        handleOpenChange(false);
                      }}
                    >
                      <span>{t("panel.overview.subagentsMore", { count: hiddenSubagentCount })}</span>
                      <ChevronRight className="size-3.5 opacity-60" aria-hidden="true" />
                    </button>
                  ) : (
                    <div className="px-2 py-1 text-xs text-muted-foreground">
                      {t("panel.overview.subagentsMore", { count: hiddenSubagentCount })}
                    </div>
                  )
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Section 4: Sources & Extensions (Skills, MCP) */}
          <Separator />
          <div className="px-1.5 py-2">
            <div className="px-2 pb-1 text-xs font-medium text-muted-foreground">
              {t("panel.overview.sourcesSection")}
            </div>
            <div className="flex flex-col gap-0.5">
              <button
                type="button"
                className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-foreground/90 transition-colors outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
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
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/70" aria-hidden="true" />
              </button>

              <button
                type="button"
                className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-foreground/90 transition-colors outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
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
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/70" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
