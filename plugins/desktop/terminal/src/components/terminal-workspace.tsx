// Unified multi-tab PTY terminal + `host-tool-shell` background jobs console shared by bottom drawer and aside panel.

import type { BackgroundJobId, ProjectId, TerminalId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelScope } from "@sokami/desktop-panel";
import type { TerminalDock } from "@sokami/desktop-shell";
import type { TerminalShellPreference } from "@sokami/host-terminals/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@sokami/ui-desktop/components/empty";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronDown, Cpu, PanelBottom, PanelRight, Plus, Square, SquareTerminal, X } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  type ActiveTerminalEntry,
  isJobInProject,
  type TerminalDataBus,
  type TerminalStore,
  terminalScopeKey,
} from "../store.ts";

const LazyXtermSurface = lazy(() => import("./xterm-surface.tsx"));

export interface TerminalWorkspaceDeps {
  readonly store: TerminalStore;
  readonly dataBus: TerminalDataBus;
  readonly autoSpawnedScopes: Set<string>;
  readonly scopeSource: Source<PanelScope>;
  readonly connectionSource: Source<ConnectionState>;
  readonly terminalDockSource: Source<TerminalDock>;
  readonly bottomOpenSource: Source<boolean>;
  readonly t: Translate;
  createTerminal(projectId: ProjectId | null, shell?: TerminalShellPreference): Promise<void>;
  attachTerminal(terminalId: TerminalId, cols: number, rows: number): Promise<{ snapshot: string }>;
  writeTerminal(terminalId: TerminalId, data: string): void;
  resizeTerminal(terminalId: TerminalId, cols: number, rows: number): void;
  killTerminal(terminalId: TerminalId): Promise<void>;
  closeTerminal(terminalId: TerminalId): Promise<void>;
  killJob(jobId: BackgroundJobId): Promise<void>;
  openExternal(url: string): void;
  toggleDock(target: TerminalDock): void;
}

export interface TerminalWorkspaceProps {
  readonly hostLocation: TerminalDock;
  readonly visible: boolean;
  readonly onCloseDrawer?: () => void;
  readonly deps: TerminalWorkspaceDeps;
}

function JobOutputView({
  job,
  connected,
  t,
  onKillJob,
}: {
  readonly job: BackgroundJobInfo;
  readonly connected: boolean;
  readonly t: Translate;
  onKillJob(jobId: BackgroundJobId): void;
}) {
  return (
    <div data-slot="terminal-job-view" className="flex size-full min-h-0 flex-col bg-background">
      <div className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5 text-xs">
        <Cpu className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium" title={job.command}>
          {job.command}
        </span>
        <Badge
          variant={job.status === "running" ? "secondary" : "outline"}
          className="h-5 px-1.5 text-[10.5px] font-normal"
        >
          {job.status === "running"
            ? t("terminal.jobs.running")
            : job.status === "killed"
              ? t("terminal.jobs.killed")
              : t("terminal.jobs.exited", { code: job.exitCode ?? 0 })}
        </Badge>
        {job.status === "running" ? (
          <Button
            type="button"
            variant="destructive"
            size="xs"
            className="h-6 gap-1 px-2 text-[11px]"
            disabled={!connected}
            onClick={() => onKillJob(job.id)}
          >
            <Square className="size-2.5 fill-current" />
            <span>{t("terminal.jobs.stop")}</span>
          </Button>
        ) : null}
      </div>
      <div className="px-3 py-1 text-[11px] text-muted-foreground">{t("terminal.jobs.cwd", { cwd: job.cwd })}</div>
      <pre className="min-h-0 flex-1 overflow-auto border-t border-border/50 bg-background px-3 py-2 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground select-text">
        {job.outputTail === "" ? t("terminal.jobs.emptyOutput") : job.outputTail}
      </pre>
    </div>
  );
}

export function TerminalWorkspace({ hostLocation, visible, onCloseDrawer, deps }: TerminalWorkspaceProps) {
  const { store, dataBus, scopeSource, connectionSource, terminalDockSource, t } = deps;
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const scope = useSyncExternalStore(scopeSource.subscribe, scopeSource.getSnapshot);
  const connection = useSyncExternalStore(connectionSource.subscribe, connectionSource.getSnapshot);
  const dock = useSyncExternalStore(terminalDockSource.subscribe, terminalDockSource.getSnapshot);

  const connected = connection.state === "connected";
  const projectId = scope.projectId;
  const scopeKey = terminalScopeKey(projectId);
  const [creating, setCreating] = useState(false);

  const scopeTerminals = useMemo(
    () => state.terminals.filter((item) => item.projectId === projectId),
    [state.terminals, projectId],
  );

  const rawActive = state.activeByScope[scopeKey] ?? null;

  // Filter background jobs relevant to current project (or show all if global scope), while keeping any job
  // explicitly inspected via `BackgroundJobsBar` visible even if its cwd lies outside the project root.
  const scopeJobs = useMemo(() => {
    if (scope.projectPath === null) return state.jobs;
    const projectPath = scope.projectPath;
    return state.jobs.filter(
      (job) => isJobInProject(job.cwd, projectPath) || (rawActive?.kind === "job" && rawActive.id === job.id),
    );
  }, [state.jobs, scope.projectPath, rawActive]);

  const activeEntry: ActiveTerminalEntry | null = useMemo(() => {
    if (rawActive !== null) {
      if (rawActive.kind === "pty" && scopeTerminals.some((item) => item.id === rawActive.id)) return rawActive;
      if (rawActive.kind === "job" && scopeJobs.some((item) => item.id === rawActive.id)) return rawActive;
    }
    if (scopeTerminals[0] !== undefined) return { kind: "pty", id: scopeTerminals[0].id };
    if (scopeJobs[0] !== undefined) return { kind: "job", id: scopeJobs[0].id };
    return null;
  }, [rawActive, scopeTerminals, scopeJobs]);

  const activeInThisHost = visible && dock === hostLocation;

  // Auto-create the first PTY tab once per scope across dock switches when opening an empty terminal view.
  useEffect(() => {
    if (!activeInThisHost || !connected || creating) return;
    if (scopeTerminals.length > 0 || scopeJobs.length > 0) return;
    if (deps.autoSpawnedScopes.has(scopeKey)) return;
    deps.autoSpawnedScopes.add(scopeKey);
    setCreating(true);
    void deps.createTerminal(projectId).finally(() => setCreating(false));
  }, [activeInThisHost, connected, creating, scopeTerminals.length, scopeJobs.length, scopeKey, projectId, deps]);

  const handleCreate = (shell?: TerminalShellPreference): void => {
    if (!connected || creating) return;
    setCreating(true);
    void deps.createTerminal(projectId, shell).finally(() => setCreating(false));
  };

  // If the terminal is currently docked in the OTHER location (e.g. bottom drawer opened while docked in aside),
  // avoid mounting duplicate xterm instances for the same PTYs and offer a 1-click move-back button.
  if (dock !== hostLocation) {
    return (
      <div className="flex size-full items-center justify-center p-4">
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span>{t("terminal.dockedElsewhere")}</span>
          <Button type="button" variant="outline" size="xs" onClick={() => deps.toggleDock(hostLocation)}>
            {t("terminal.moveBackHere")}
          </Button>
        </div>
      </div>
    );
  }

  const activePty =
    activeEntry?.kind === "pty" ? (scopeTerminals.find((item) => item.id === activeEntry.id) ?? null) : null;
  const activeJob = activeEntry?.kind === "job" ? (scopeJobs.find((item) => item.id === activeEntry.id) ?? null) : null;

  return (
    <div
      data-slot="terminal-workspace"
      data-dock={hostLocation}
      className="flex size-full min-h-0 flex-col bg-background text-foreground"
    >
      {/* Multi-tab header bar */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border bg-muted/20 px-2">
        <div
          role="tablist"
          aria-label={t("terminal.title")}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {scopeTerminals.map((term) => {
            const isActive = activeEntry?.kind === "pty" && activeEntry.id === term.id;
            return (
              <div
                key={term.id}
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                data-slot="terminal-tab"
                data-terminal-id={term.id}
                className={cn(
                  "group flex h-7 max-w-44 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs transition-colors select-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isActive
                    ? "bg-accent text-accent-foreground font-medium"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
                onClick={() => store.actions.setActive(scopeKey, { kind: "pty", id: term.id })}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    store.actions.setActive(scopeKey, { kind: "pty", id: term.id });
                  }
                }}
              >
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    term.status === "running" ? "bg-success" : "bg-muted-foreground/50",
                  )}
                  aria-hidden="true"
                />
                <SquareTerminal className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                <span className="min-w-0 truncate">{term.title}</span>
                <button
                  type="button"
                  aria-label={t("terminal.closeTab")}
                  className={cn(
                    "ml-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-opacity hover:bg-background/70 hover:text-foreground",
                    isActive ? "opacity-75 hover:opacity-100" : "opacity-0 group-hover:opacity-75 hover:opacity-100",
                  )}
                  onClick={(event) => {
                    event.stopPropagation();
                    void deps.closeTerminal(term.id);
                  }}
                >
                  <X className="size-3" />
                </button>
              </div>
            );
          })}

          {scopeJobs.map((job) => {
            const isActive = activeEntry?.kind === "job" && activeEntry.id === job.id;
            return (
              <button
                key={job.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                data-slot="terminal-job-tab"
                className={cn(
                  "flex h-7 max-w-48 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs transition-colors select-none",
                  isActive
                    ? "bg-accent text-accent-foreground font-medium"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
                onClick={() => store.actions.setActive(scopeKey, { kind: "job", id: job.id })}
              >
                {job.status === "running" ? (
                  <Spinner className="size-3 shrink-0" />
                ) : (
                  <Cpu className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                )}
                <Badge variant="outline" className="h-4 px-1 text-[9.5px] font-normal">
                  {t("terminal.jobs.badge")}
                </Badge>
                <span className="min-w-0 truncate font-mono text-[11px]">{job.command}</span>
              </button>
            );
          })}
        </div>

        {/* Right controls: New Terminal + Shell picker + Dock toggle + Close drawer */}
        <div className="flex shrink-0 items-center gap-0.5">
          <div className="inline-flex items-center">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="size-6 rounded-r-none"
                    disabled={!connected || creating}
                    aria-label={t("terminal.new")}
                    onClick={() => handleCreate()}
                  />
                }
              >
                {creating ? <Spinner className="size-3" /> : <Plus className="size-3.5" />}
              </TooltipTrigger>
              <TooltipContent>{t("terminal.new")}</TooltipContent>
            </Tooltip>

            {state.shells.length > 0 ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="size-6 w-4 rounded-l-none text-muted-foreground"
                      disabled={!connected || creating}
                      aria-label={t("terminal.newWithShell")}
                    />
                  }
                >
                  <ChevronDown className="size-3" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  {state.shells.map((sh) => (
                    <DropdownMenuItem key={sh.kind} onClick={() => handleCreate(sh.kind === "sh" ? "auto" : sh.kind)}>
                      <SquareTerminal className="size-3.5 text-muted-foreground" />
                      <span>{sh.label}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>

          {activePty !== null && activePty.status === "running" ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="size-6 text-muted-foreground hover:text-destructive"
                    aria-label={t("terminal.kill")}
                    onClick={() => void deps.killTerminal(activePty.id)}
                  />
                }
              >
                <Square className="size-3" />
              </TooltipTrigger>
              <TooltipContent>{t("terminal.kill")}</TooltipContent>
            </Tooltip>
          ) : null}

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="size-6 text-muted-foreground hover:text-foreground"
                  aria-label={hostLocation === "bottom" ? t("terminal.dockToAside") : t("terminal.dockToBottom")}
                  onClick={() => deps.toggleDock(hostLocation === "bottom" ? "aside" : "bottom")}
                />
              }
            >
              {hostLocation === "bottom" ? <PanelRight className="size-3.5" /> : <PanelBottom className="size-3.5" />}
            </TooltipTrigger>
            <TooltipContent>
              {hostLocation === "bottom" ? t("terminal.dockToAside") : t("terminal.dockToBottom")}
            </TooltipContent>
          </Tooltip>

          {onCloseDrawer !== undefined ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="size-6 text-muted-foreground hover:text-foreground"
                    aria-label={t("terminal.closeDrawer")}
                    onClick={onCloseDrawer}
                  />
                }
              >
                <X className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent>{t("terminal.closeDrawer")}</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </div>

      {/* Main terminal viewport */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {scopeTerminals.length === 0 && scopeJobs.length === 0 ? (
          <div className="flex size-full items-center justify-center p-4">
            {creating ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Spinner className="size-4" />
                <span>{t("terminal.loading")}</span>
              </div>
            ) : (
              <Empty>
                <EmptyMedia variant="icon">
                  <SquareTerminal className="size-4" />
                </EmptyMedia>
                <EmptyHeader>
                  <EmptyTitle>{t("terminal.emptyTitle")}</EmptyTitle>
                  <EmptyDescription>{t("terminal.emptyDescription")}</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!connected}
                    onClick={() => handleCreate()}
                  >
                    <Plus className="size-3.5" />
                    <span>{t("terminal.new")}</span>
                  </Button>
                </EmptyContent>
              </Empty>
            )}
          </div>
        ) : (
          <>
            {scopeTerminals.map((term) => {
              const isSelected = activeEntry?.kind === "pty" && activeEntry.id === term.id;
              return (
                <div
                  key={term.id}
                  hidden={!isSelected}
                  className={cn("flex size-full flex-col overflow-hidden", !isSelected && "hidden")}
                >
                  {term.status === "exited" ? (
                    <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-3 py-1 text-xs text-muted-foreground">
                      <span>
                        {term.exitCode !== null
                          ? t("terminal.exited", { code: term.exitCode })
                          : t("terminal.exitedUnknown")}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => handleCreate()}
                      >
                        {t("terminal.relaunch")}
                      </Button>
                    </div>
                  ) : null}
                  <div className="min-h-0 flex-1 overflow-hidden">
                    <Suspense
                      fallback={
                        <div className="flex size-full items-center justify-center gap-2 text-xs text-muted-foreground">
                          <Spinner className="size-4" />
                          <span>{t("terminal.loading")}</span>
                        </div>
                      }
                    >
                      <LazyXtermSurface
                        terminalId={term.id}
                        active={isSelected && visible}
                        dataBus={dataBus}
                        attach={deps.attachTerminal}
                        write={deps.writeTerminal}
                        resize={deps.resizeTerminal}
                        openExternal={deps.openExternal}
                      />
                    </Suspense>
                  </div>
                </div>
              );
            })}

            {activeJob !== null ? (
              <JobOutputView
                job={activeJob}
                connected={connected}
                t={t}
                onKillJob={(jobId) => void deps.killJob(jobId)}
              />
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
