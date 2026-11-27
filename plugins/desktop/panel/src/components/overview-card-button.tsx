// Floating Overview Card trigger & popover mounted in `workbench.main.actions`:
// combines quick workbench launchers, live Git/diff stats, subagent activity, changed files, and skills/MCP shortcuts.

import { Button } from "@sokami/ui-desktop/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@sokami/ui-desktop/components/popover";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  CheckCircle2,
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
const MAX_CHANGED_FILES = 4;

/** Renders the floating Overview Card toggle button and anchored popover in the conversation header. */
export function OverviewCardButton({
  t,
  useScope,
  useKinds,
  useOverview,
  onOpenChange,
  onLaunch,
  onOpenChangeFile,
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
          } => def.launcher !== undefined && (def.launcher.enabled?.(scope) ?? true),
        )
        .sort((a, b) => a.launcher.order - b.launcher.order),
    [kinds, scope],
  );

  const runningSubagents = useMemo(
    () => overview.subagents.filter((sub) => sub.status === "running" || sub.status === "awaiting_approval"),
    [overview.subagents],
  );

  const hasActivity = runningSubagents.length > 0 || overview.changes.files.length > 0;
  const handleOpenChange = (next: boolean): void => {
    setOpen(next);
    onOpenChange(next);
  };

  const renderLauncherMeta = (kind: string) => {
    if (kind === "changes.review" && overview.changes.files.length > 0) {
      return (
        <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
          <span className="text-success">+{overview.changes.additions}</span>
          <span className="text-destructive">-{overview.changes.deletions}</span>
        </span>
      );
    }
    if (kind === "git.panel" && overview.git !== null) {
      return (
        <span className="ml-auto inline-flex max-w-[116px] shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          <span className="truncate font-mono">{overview.git.branch}</span>
          {overview.git.dirtyCount > 0 ? (
            <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none text-foreground/80">
              {overview.git.dirtyCount}
            </span>
          ) : null}
        </span>
      );
    }
    if (kind === "diagnostics.problems" && overview.diagnostics !== null) {
      const { errorCount, warningCount } = overview.diagnostics;
      if (errorCount === 0 && warningCount === 0) return null;
      return (
        <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
          {errorCount > 0 ? <span className="text-destructive">{errorCount}</span> : null}
          {warningCount > 0 ? <span className="text-warning">{warningCount}</span> : null}
        </span>
      );
    }
    return null;
  };

  const visibleSubagents = overview.subagents.slice(0, MAX_SUBAGENTS);
  const hiddenSubagentCount = Math.max(0, overview.subagents.length - MAX_SUBAGENTS);
  const visibleChangedFiles = overview.changes.files.slice(0, MAX_CHANGED_FILES);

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
                    "relative shrink-0 text-muted-foreground hover:bg-muted hover:text-foreground dark:hover:bg-muted/60",
                    open && "bg-accent text-foreground hover:bg-accent",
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
                runningSubagents.length > 0 ? "bg-primary" : "bg-success",
              )}
            />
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
        className="w-[292px] gap-0 overflow-hidden rounded-2xl border border-border/80 bg-popover/95 p-0 text-popover-foreground shadow-2xl ring-0 backdrop-blur-md"
      >
        <div className="max-h-[min(72vh,520px)] overflow-y-auto">
          {/* Section 1: Overview & Quick Workbench Launchers */}
          <div className="px-1.5 pt-2 pb-1.5">
            <div className="flex items-center justify-between gap-2 px-2 pb-1">
              <span className="text-[11px] font-medium text-muted-foreground">{t("panel.overview.title")}</span>
              {scope.projectName !== null ? (
                <span className="inline-flex max-w-[180px] items-center gap-1 truncate text-[11px] text-muted-foreground">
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

          {/* Section 2: Session Changed Files (shown when edits exist in current session) */}
          {visibleChangedFiles.length > 0 ? (
            <div className="border-t border-border/60 px-1.5 py-2">
              <div className="flex items-center justify-between gap-2 px-2 pb-1">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                  <span>{t("panel.overview.changesSection")}</span>
                  <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none text-foreground/75">
                    {overview.changes.files.length}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1 font-mono text-[11px]">
                  <span className="text-success">+{overview.changes.additions}</span>
                  <span className="text-destructive">-{overview.changes.deletions}</span>
                </span>
              </div>
              <div className="flex flex-col gap-0.5">
                {visibleChangedFiles.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    className="flex h-7.5 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-foreground/90 transition-colors outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      onOpenChangeFile(file);
                      handleOpenChange(false);
                    }}
                  >
                    <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{file.display}</span>
                    {file.additions !== null || file.deletions !== null ? (
                      <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10px]">
                        {file.additions !== null && file.additions > 0 ? (
                          <span className="text-success">+{file.additions}</span>
                        ) : null}
                        {file.deletions !== null && file.deletions > 0 ? (
                          <span className="text-destructive">-{file.deletions}</span>
                        ) : null}
                      </span>
                    ) : null}
                  </button>
                ))}
                {overview.changes.files.length > MAX_CHANGED_FILES ? (
                  <button
                    type="button"
                    className="flex h-7 w-full items-center justify-between rounded-lg px-2 text-xs text-muted-foreground transition-colors outline-none hover:bg-accent/70 hover:text-foreground"
                    onClick={() => {
                      const reviewDef = enabledLaunchers.find((d) => d.kind === "changes.review");
                      if (reviewDef !== undefined) onLaunch(reviewDef, scope);
                      handleOpenChange(false);
                    }}
                  >
                    <span>{t("panel.overview.viewAllChanges")}</span>
                    <ChevronRight className="size-3.5 opacity-60" />
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Section 3: Subagents */}
          <div className="border-t border-border/60 px-1.5 py-2">
            <div className="flex items-center justify-between gap-2 px-2 py-0.5">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                <span>{t("panel.overview.subagentsSection")}</span>
                <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none text-foreground/75">
                  {overview.subagents.length}
                </span>
              </span>
              {runningSubagents.length > 0 ? (
                <span className="inline-flex items-center gap-1 text-[11px] text-primary">
                  <Spinner className="size-2.5" />
                  <span>{t("panel.overview.subagentsRunning", { count: runningSubagents.length })}</span>
                </span>
              ) : null}
            </div>

            {visibleSubagents.length > 0 ? (
              <div className="mt-1 flex flex-col gap-0.5">
                {visibleSubagents.map((sub) => (
                  <button
                    key={sub.sessionId}
                    type="button"
                    className="flex h-7.5 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-foreground/90 transition-colors outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      onOpenSession(sub.sessionId);
                      handleOpenChange(false);
                    }}
                  >
                    {sub.status === "running" ? (
                      <Spinner className="size-3 shrink-0 text-primary" />
                    ) : sub.status === "awaiting_approval" ? (
                      <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />
                    ) : sub.status === "completed" ? (
                      <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                    ) : sub.status === "failed" ? (
                      <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
                    ) : (
                      <span className="size-2 shrink-0 rounded-full bg-muted-foreground/60" aria-hidden="true" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{sub.title || sub.role}</span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {t(`panel.overview.subagentStatus.${sub.status}`)}
                    </span>
                  </button>
                ))}
                {hiddenSubagentCount > 0 ? (
                  <div className="px-2 py-1 text-[11px] text-muted-foreground">
                    {t("panel.overview.subagentsMore", { count: hiddenSubagentCount })}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Section 4: Sources & Extensions (Skills, MCP) */}
          <div className="border-t border-border/60 px-1.5 py-2">
            <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">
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
                  <span className="shrink-0 text-[11px] text-muted-foreground">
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
                  <span className="shrink-0 text-[11px] text-muted-foreground">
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
