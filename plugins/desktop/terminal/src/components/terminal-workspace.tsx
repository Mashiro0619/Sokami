// Unified multi-tab PTY terminal + `host-tool-shell` background jobs console shared by bottom drawer and aside panel.

import type { BackgroundJobId, ProjectId, ResultOf, SessionId, TerminalId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelScope } from "@sokami/desktop-panel";
import type { TerminalDock } from "@sokami/desktop-shell";
import type { TerminalShellPreference } from "@sokami/host-terminals/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertAction, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { ButtonGroup } from "@sokami/ui-desktop/components/button-group";
import { CodeBlock, CodeBlockContent } from "@sokami/ui-desktop/components/code-block";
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
import { Tabs, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { Details } from "@sokami/ui-desktop/composed/details";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronDown, Cpu, PanelBottom, PanelRight, Plus, Square, SquareTerminal, X } from "lucide-react";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type ActiveTerminalEntry,
  isJobInProject,
  type TerminalDataBus,
  type TerminalStore,
  type TerminalViewState,
  terminalScopeKey,
} from "../store.ts";
import { useConfirmTarget } from "./use-confirm-target.ts";

const LazyXtermSurface = lazy(() => import("./xterm-surface.tsx"));

export interface TerminalWorkspaceDeps {
  readonly store: TerminalStore;
  readonly dataBus: TerminalDataBus;
  readonly autoSpawnedScopes: Set<string>;
  readonly scopeSource: Source<PanelScope>;
  readonly connectionSource: Source<ConnectionState>;
  readonly terminalDockSource: Source<TerminalDock>;
  readonly bottomOpenSource: Source<boolean>;
  readonly asideOpenSource: Source<boolean>;
  readonly t: Translate;
  refreshTerminals(): Promise<void>;
  createTerminal(
    projectId: ProjectId | null,
    shell?: TerminalShellPreference,
    sessionId?: SessionId | null,
  ): Promise<void>;
  attachTerminal(terminalId: TerminalId, cols?: number, rows?: number): Promise<{ snapshot: string; seq: number }>;
  detachTerminal(terminalId: TerminalId): void;
  writeTerminal(terminalId: TerminalId, data: string): Promise<void>;
  resizeTerminal(terminalId: TerminalId, cols: number, rows: number): Promise<void>;
  killTerminal(terminalId: TerminalId): Promise<void>;
  closeTerminal(terminalId: TerminalId): Promise<void>;
  killJob(jobId: BackgroundJobId): Promise<void>;
  dismissJob(jobId: BackgroundJobId): Promise<void>;
  readJobOutput(jobId: BackgroundJobId): Promise<ResultOf<"shell/readJobOutput">>;
  openExternal(url: string): void;
  toggleDock(target: TerminalDock): void;
}

export interface TerminalWorkspaceProps {
  readonly hostLocation: TerminalDock;
  readonly visible: boolean;
  readonly state: TerminalViewState;
  readonly scope: PanelScope;
  readonly connection: ConnectionState;
  readonly dock: TerminalDock;
  readonly onCloseDrawer?: () => void;
  readonly deps: TerminalWorkspaceDeps;
}

function JobOutputView({
  job,
  connected,
  t,
  onKillJob,
  onReadJobOutput,
}: {
  readonly job: BackgroundJobInfo;
  readonly connected: boolean;
  readonly t: Translate;
  onKillJob(jobId: BackgroundJobId): void;
  onReadJobOutput(jobId: BackgroundJobId): Promise<ResultOf<"shell/readJobOutput">>;
}) {
  const [snapshot, setSnapshot] = useState<{ text: string; total: number; shown: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const output = useRef<HTMLPreElement>(null);
  const tailBytes = new TextEncoder().encode(job.outputTail).byteLength;
  const displayed = snapshot?.text ?? job.outputTail;
  const shown = snapshot?.shown ?? tailBytes;
  const latest = Math.max(job.outputBytes, snapshot?.total ?? 0);
  const retained = (snapshot?.total ?? 0) > job.outputBytes ? shown : job.retainedBytes;
  const older = snapshot !== null && snapshot.total < job.outputBytes;
  const canLoad = older || shown < retained;

  // Live mode consumes the existing 4 KiB notifications. Never poll the full buffer on every update.
  useLayoutEffect(() => {
    const element = output.current;
    if (snapshot === null && element !== null && displayed !== "") element.scrollTop = element.scrollHeight;
  }, [displayed, snapshot]);

  const readSnapshot = async () => {
    setLoading(true);
    setFailed(false);
    try {
      const { info, output } = await onReadJobOutput(job.id);
      setSnapshot({ text: output, total: info.outputBytes, shown: info.retainedBytes });
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };
  const status =
    job.status === "running"
      ? t("terminal.jobs.running")
      : job.status === "killed"
        ? t("terminal.jobs.killed")
        : job.exitSignal !== null
          ? t("terminal.jobs.signaled", { signal: job.exitSignal })
          : job.exitCode === null
            ? t("terminal.jobs.unknown")
            : t("terminal.jobs.exited", { code: job.exitCode });

  return (
    <div data-slot="terminal-job-view" className="flex size-full min-h-0 flex-col bg-background">
      <div className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5 text-xs">
        <Cpu className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <Tooltip>
          <TooltipTrigger render={<span className="min-w-0 flex-1 truncate font-mono text-xs font-medium" />}>
            {job.command}
          </TooltipTrigger>
          <TooltipContent className="max-w-md font-mono break-all">{job.command}</TooltipContent>
        </Tooltip>
        <Badge variant={job.status === "running" ? "secondary" : "outline"}>{status}</Badge>
        {canLoad ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!connected || loading}
            onClick={() => void readSnapshot()}
          >
            {loading
              ? t("terminal.jobs.loadingFull")
              : older
                ? t("terminal.jobs.refresh")
                : t("terminal.jobs.loadFull")}
          </Button>
        ) : null}
        {snapshot !== null && (job.status === "running" || older) ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!connected || loading}
            onClick={() => {
              setSnapshot(null);
              setFailed(false);
            }}
          >
            {t("terminal.jobs.follow")}
          </Button>
        ) : null}
        {job.status === "running" ? (
          <Button type="button" variant="destructive" size="xs" disabled={!connected} onClick={() => onKillJob(job.id)}>
            <Square className="size-2.5 fill-current" />
            <span>{t("terminal.jobs.stop")}</span>
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-1 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate" title={job.cwd}>
          {t("terminal.jobs.cwd", { cwd: job.cwd })}
        </span>
        <span>{t("terminal.jobs.bytes", { shown, retained, total: latest })}</span>
        {retained < latest ? <span className="text-warning">{t("terminal.jobs.truncated")}</span> : null}
        {snapshot !== null && (job.status === "running" || older) ? <span>{t("terminal.jobs.paused")}</span> : null}
        {!connected ? <span className="text-warning">{t("terminal.jobs.offline")}</span> : null}
        {failed ? <span className="text-destructive">{t("terminal.jobs.loadFullFailed")}</span> : null}
      </div>
      <CodeBlock size="sm" className="min-h-0 flex-1 rounded-none border-t border-border/50 bg-background">
        <CodeBlockContent
          ref={output}
          wrap
          className="h-full"
          onScroll={({ currentTarget }) => {
            if (snapshot !== null || job.status !== "running") return;
            if (currentTarget.scrollTop + currentTarget.clientHeight < currentTarget.scrollHeight - 8) {
              setSnapshot({ text: displayed, total: job.outputBytes, shown });
            }
          }}
        >
          {displayed === "" ? t("terminal.jobs.emptyOutput") : displayed}
        </CodeBlockContent>
      </CodeBlock>
    </div>
  );
}

export function TerminalWorkspace({
  hostLocation,
  visible,
  state,
  scope,
  connection,
  dock,
  onCloseDrawer,
  deps,
}: TerminalWorkspaceProps) {
  const { store, dataBus, t } = deps;

  const connected = connection.state === "connected";
  const projectId = scope.projectId;
  const sessionId = scope.sessionId;
  const isolatedSessionId =
    sessionId !== null &&
    (projectId === null || (scope.workspacePath !== null && scope.workspacePath !== scope.projectPath))
      ? sessionId
      : null;
  const scopeKey = terminalScopeKey(projectId, isolatedSessionId);
  const [creating, setCreating] = useState(false);
  const creatingSlow = useLasting(creating);
  const [confirmAction, setConfirmAction, dialogTarget] = useConfirmTarget<
    | { readonly kind: "closePty"; readonly id: TerminalId; readonly title: string }
    | { readonly kind: "killPty"; readonly id: TerminalId; readonly title: string }
    | { readonly kind: "killJob"; readonly id: BackgroundJobId; readonly command: string }
  >();

  // Clear pending close/kill confirmation when switching scope or after the target PTY/job exits.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset confirmation when workspace scope changes.
  useEffect(() => {
    setConfirmAction(null);
  }, [scopeKey, setConfirmAction]);

  useEffect(() => {
    if (confirmAction === null) return;
    if (confirmAction.kind === "killJob") {
      const job = state.jobs.find((item) => item.id === confirmAction.id);
      if (job === undefined || job.status !== "running") setConfirmAction(null);
    } else if (
      !state.terminals.some(
        (item) => item.id === confirmAction.id && (item.status === "running" || item.status === "unconfirmed"),
      )
    ) {
      setConfirmAction(null);
    }
  }, [confirmAction, state.jobs, state.terminals, setConfirmAction]);

  const scopeTerminals = useMemo(
    () => state.terminals.filter((item) => terminalScopeKey(item.projectId, item.sessionId) === scopeKey),
    [state.terminals, scopeKey],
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
    if (!activeInThisHost || !connected || !state.terminalsReady || creating) return;
    if (deps.autoSpawnedScopes.has(scopeKey)) return;
    deps.autoSpawnedScopes.add(scopeKey);
    if (scopeTerminals.length > 0 || scopeJobs.length > 0) return;
    setCreating(true);
    void deps.createTerminal(projectId, undefined, isolatedSessionId).finally(() => setCreating(false));
  }, [
    activeInThisHost,
    state.terminalsReady,
    connected,
    creating,
    scopeTerminals.length,
    scopeJobs.length,
    scopeKey,
    projectId,
    isolatedSessionId,
    deps,
  ]);

  const handleCreate = (shell?: TerminalShellPreference): void => {
    if (!connected || creating) return;
    setCreating(true);
    void deps.createTerminal(projectId, shell, isolatedSessionId).finally(() => setCreating(false));
  };

  // If the terminal is currently docked in the OTHER location (e.g. bottom drawer opened while docked in aside),
  // avoid mounting duplicate xterm instances for the same PTYs and offer a 1-click move-back button.
  if (dock !== hostLocation) {
    return (
      <div className="flex size-full items-center justify-center p-4">
        <Empty>
          <EmptyHeader>
            <EmptyDescription>{t("terminal.dockedElsewhere")}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button type="button" variant="outline" size="sm" onClick={() => deps.toggleDock(hostLocation)}>
              {t("terminal.moveBackHere")}
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    );
  }

  const activePty =
    activeEntry?.kind === "pty" ? (scopeTerminals.find((item) => item.id === activeEntry.id) ?? null) : null;
  const activeJob = activeEntry?.kind === "job" ? (scopeJobs.find((item) => item.id === activeEntry.id) ?? null) : null;
  const activeTabValue = activeEntry === null ? "" : `${activeEntry.kind}:${activeEntry.id}`;

  return (
    <div
      data-slot="terminal-workspace"
      data-dock={hostLocation}
      className="flex size-full min-h-0 flex-col bg-background text-foreground"
    >
      {/* Multi-tab header bar */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border bg-muted/20 px-2">
        <Tabs
          value={activeTabValue}
          onValueChange={(next) => {
            if (typeof next !== "string") return;
            if (next.startsWith("pty:")) {
              store.actions.setActive(scopeKey, { kind: "pty", id: next.slice(4) as TerminalId });
            } else if (next.startsWith("job:")) {
              store.actions.setActive(scopeKey, { kind: "job", id: next.slice(4) as BackgroundJobId });
            }
          }}
          className="min-w-0 flex-1 gap-0"
        >
          <TabsList
            variant="pill"
            size="auto"
            aria-label={t("terminal.title")}
            className="w-full justify-start gap-1 overflow-x-auto scroll-fade-x no-scrollbar p-0"
          >
            {scopeTerminals.map((term) => {
              const isActive = activeEntry?.kind === "pty" && activeEntry.id === term.id;
              return (
                <div key={term.id} className="group/tab relative flex max-w-60 shrink-0 items-center">
                  <TabsTrigger
                    value={`pty:${term.id}`}
                    data-slot="terminal-tab"
                    data-terminal-id={term.id}
                    className="h-7 w-full min-w-0 flex-none cursor-pointer gap-1.5 overflow-hidden rounded-lg pr-7 pl-2 text-xs font-normal transition-colors duration-100 not-data-active:group-hover/tab:bg-secondary/75"
                  >
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        term.status === "running"
                          ? "bg-success"
                          : term.status === "unconfirmed"
                            ? "bg-destructive"
                            : "bg-muted-foreground/50",
                      )}
                      aria-hidden="true"
                    />
                    <SquareTerminal className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                    <span className="min-w-0 truncate">{term.title}</span>
                  </TabsTrigger>
                  {term.status === "stopping" ? (
                    <Spinner className="pointer-events-none absolute right-2 size-3" label={t("terminal.stopping")} />
                  ) : (
                    <IconActionButton
                      tooltip={t("terminal.closeTab")}
                      side="bottom"
                      size="icon-xs"
                      tabIndex={isActive ? 0 : -1}
                      className="absolute right-0.5 z-10 size-6 text-muted-foreground transition-colors hover:bg-background/70 hover:text-foreground"
                      onClick={() => {
                        if (term.status !== "exited") {
                          setConfirmAction({ kind: "closePty", id: term.id, title: term.title });
                        } else {
                          void deps.closeTerminal(term.id);
                        }
                      }}
                    >
                      <X className="size-3" />
                    </IconActionButton>
                  )}
                </div>
              );
            })}

            {scopeJobs.map((job) => (
              <div key={job.id} className="group/tab flex flex-none items-center rounded-md">
                <TabsTrigger
                  value={`job:${job.id}`}
                  data-slot="terminal-job-tab"
                  className="h-7 max-w-44 flex-none gap-1.5 rounded-lg px-2 text-xs font-normal not-data-active:hover:bg-secondary/75"
                >
                  {job.status === "running" ? (
                    <Spinner className="size-3 shrink-0" />
                  ) : (
                    <Cpu className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                  )}
                  <Badge variant="outline" className="px-1.5">
                    {t("terminal.jobs.badge")}
                  </Badge>
                  <span className="min-w-0 truncate font-mono text-xs">{job.command}</span>
                </TabsTrigger>
                {job.status !== "running" ? (
                  <IconActionButton
                    tooltip={t("terminal.jobs.closeTab")}
                    side="bottom"
                    size="icon-xs"
                    className="mr-0.5 size-6 text-muted-foreground hover:text-foreground"
                    onClick={() => void deps.dismissJob(job.id)}
                  >
                    <X className="size-3" />
                  </IconActionButton>
                ) : null}
              </div>
            ))}
          </TabsList>
        </Tabs>

        {/* Right controls: New Terminal + Shell picker + Dock toggle + Close drawer */}
        <div className="flex shrink-0 items-center gap-0.5">
          <ButtonGroup>
            <IconActionButton
              tooltip={t("terminal.new")}
              size="icon-xs"
              wrapDisabledTooltip={false}
              disabled={!connected || creating}
              onClick={() => handleCreate()}
            >
              {creatingSlow ? <Spinner className="size-3" /> : <Plus className="size-3.5" />}
            </IconActionButton>

            {state.shells.length > 0 ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="size-6 text-muted-foreground"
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
                      <span>{sh.kind === "cmd" ? t("terminal.settings.shellCmd") : sh.label}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </ButtonGroup>

          {activePty !== null && (activePty.status === "running" || activePty.status === "unconfirmed") ? (
            <IconActionButton
              tooltip={t("terminal.kill")}
              size="icon-xs"
              className="size-6 text-muted-foreground hover:text-destructive"
              onClick={() => setConfirmAction({ kind: "killPty", id: activePty.id, title: activePty.title })}
            >
              <Square className="size-3" />
            </IconActionButton>
          ) : null}

          <IconActionButton
            tooltip={hostLocation === "bottom" ? t("terminal.dockToAside") : t("terminal.dockToBottom")}
            size="icon-xs"
            className="size-6 text-muted-foreground hover:text-foreground"
            onClick={() => deps.toggleDock(hostLocation === "bottom" ? "aside" : "bottom")}
          >
            {hostLocation === "bottom" ? <PanelRight className="size-3.5" /> : <PanelBottom className="size-3.5" />}
          </IconActionButton>

          {onCloseDrawer !== undefined ? (
            <IconActionButton
              tooltip={t("terminal.closeDrawer")}
              size="icon-xs"
              className="size-6 text-muted-foreground hover:text-foreground"
              onClick={onCloseDrawer}
            >
              <X className="size-3.5" />
            </IconActionButton>
          ) : null}
        </div>
      </div>

      {connected && state.listError !== null ? (
        <Alert variant="destructive" className="flex max-h-full shrink-0 flex-wrap items-center gap-2 overflow-y-auto">
          <AlertDescription className="min-w-0 flex-[1_1_15rem]">
            {t("terminal.listFailed")}
            <Details text={state.listError} />
          </AlertDescription>
          <Button className="w-fit" size="xs" variant="outline" onClick={() => void deps.refreshTerminals()}>
            {t("terminal.reload")}
          </Button>
        </Alert>
      ) : null}
      {/* Main terminal viewport */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {scopeTerminals.length === 0 && scopeJobs.length === 0 ? (
          <div className="flex size-full items-center justify-center p-4">
            {!connected ? (
              <Alert>
                <AlertDescription>{t("terminal.disconnected")}</AlertDescription>
              </Alert>
            ) : state.listError !== null ? null : creating || !state.terminalsReady ? (
              creatingSlow || !state.terminalsReady ? (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Spinner className="size-4" />
                  <span>{t("terminal.loading")}</span>
                </div>
              ) : null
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
                    variant="secondary"
                    size="sm"
                    disabled={!connected || creating}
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
            {activePty !== null && activeInThisHost ? (
              <div key={activePty.id} className="flex size-full flex-col overflow-hidden">
                {activePty.status === "stopping" || activePty.status === "unconfirmed" ? (
                  <div role="status" className="shrink-0 border-b px-3 py-1.5 text-xs text-muted-foreground">
                    {activePty.status === "stopping" ? t("terminal.stopping") : t("terminal.stopFailed")}
                  </div>
                ) : null}
                {activePty.status === "exited" ? (
                  <Alert className="rounded-none border-x-0 border-t-0 py-1.5 has-data-[slot=alert-action]:pr-24">
                    <AlertDescription className="text-xs">
                      {activePty.exitCode !== null
                        ? t("terminal.exited", { code: activePty.exitCode })
                        : t("terminal.exitedUnknown")}
                    </AlertDescription>
                    <AlertAction className="top-1 right-2">
                      <Button type="button" variant="outline" size="xs" onClick={() => handleCreate()}>
                        {t("terminal.relaunch")}
                      </Button>
                    </AlertAction>
                  </Alert>
                ) : null}
                <div className="min-h-0 flex-1 overflow-hidden">
                  {!connected ? (
                    <Alert>
                      <AlertDescription>{t("terminal.disconnected")}</AlertDescription>
                    </Alert>
                  ) : (
                    <Suspense
                      fallback={
                        <div className="flex size-full items-center justify-center gap-2 text-xs text-muted-foreground">
                          <Spinner className="size-4" />
                          <span>{t("terminal.loading")}</span>
                        </div>
                      }
                    >
                      <LazyXtermSurface
                        terminalId={activePty.id}
                        running={activePty.status === "running"}
                        dataBus={dataBus}
                        t={t}
                        attach={deps.attachTerminal}
                        detach={deps.detachTerminal}
                        write={deps.writeTerminal}
                        resize={deps.resizeTerminal}
                        onClose={() => {
                          if (activePty.status === "stopping") return;
                          if (activePty.status !== "exited")
                            setConfirmAction({ kind: "closePty", id: activePty.id, title: activePty.title });
                          else void deps.closeTerminal(activePty.id);
                        }}
                        openExternal={deps.openExternal}
                      />
                    </Suspense>
                  )}
                </div>
              </div>
            ) : null}

            {activeJob !== null && activeInThisHost ? (
              <JobOutputView
                key={activeJob.id}
                job={activeJob}
                connected={connected}
                t={t}
                onKillJob={(jobId) => setConfirmAction({ kind: "killJob", id: jobId, command: activeJob.command })}
                onReadJobOutput={(jobId) => deps.readJobOutput(jobId)}
              />
            ) : null}
          </>
        )}
      </div>

      <ConfirmDialog
        open={confirmAction !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmAction(null);
        }}
        title={
          dialogTarget?.kind === "closePty"
            ? t("terminal.confirm.closeRunningTitle")
            : dialogTarget?.kind === "killPty"
              ? t("terminal.confirm.killTitle")
              : t("terminal.confirm.stopJobTitle")
        }
        description={
          dialogTarget?.kind === "closePty"
            ? t("terminal.confirm.closeRunningBody", { title: dialogTarget.title })
            : dialogTarget?.kind === "killPty"
              ? t("terminal.confirm.killBody", { title: dialogTarget.title })
              : t("terminal.confirm.stopJobBody", { command: dialogTarget?.command ?? "" })
        }
        cancelLabel={t("terminal.confirm.cancel")}
        confirmLabel={
          dialogTarget?.kind === "closePty"
            ? t("terminal.confirm.closeRunningAction")
            : dialogTarget?.kind === "killPty"
              ? t("terminal.confirm.killAction")
              : t("terminal.confirm.stopJobAction")
        }
        confirmVariant="destructive"
        onConfirm={() => {
          if (confirmAction === null) return;
          if (confirmAction.kind === "closePty") return deps.closeTerminal(confirmAction.id);
          if (confirmAction.kind === "killPty") return deps.killTerminal(confirmAction.id);
          return deps.killJob(confirmAction.id);
        }}
      />
    </div>
  );
}
