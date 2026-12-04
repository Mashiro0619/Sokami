// Attached composer header rows for Subagent breadcrumbs, active/recent subagent pills, and Worktree drawer,
// plus urgent approval-bubbling Alerts registered into `composer.notice`.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { ComposerHeaderProps, ComposerNoticeProps } from "@sokami/desktop-composer";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanesState } from "@sokami/desktop-sessions";
import type {
  GitIntegrateStrategy,
  ManagedWorktreeInspectResult,
  ManagedWorktreeIntegrateResult,
} from "@sokami/host-git/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertAction, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { SubagentOrb } from "@sokami/ui-desktop/composed/subagent-orb";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { AlertTriangle, ArrowLeft, Bot, GitBranch, GitMerge, Square, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { collectDescendantWaitingApprovals } from "../helpers.ts";

export interface SubagentApprovalNoticeProps extends ComposerNoticeProps {
  readonly t: Translate;
  readonly subagentsSource: Source<readonly SubagentInfo[]>;
  onOpenSession(sessionId: SessionId): void;
}

/** Urgent warning banner in `composer.notice` when any descendant subagent is blocked waiting for user approval. */
export function SubagentApprovalNotice({ target, t, subagentsSource, onOpenSession }: SubagentApprovalNoticeProps) {
  const allSubagents = useSyncExternalStore(subagentsSource.subscribe, subagentsSource.getSnapshot);
  if (target.kind !== "session") return null;

  const waitingApproval = collectDescendantWaitingApprovals(target.sessionId, allSubagents);
  if (waitingApproval.length === 0) return null;

  return (
    <>
      {waitingApproval.map(({ child, rolePath }) => (
        <Alert
          key={`apr:${child.sessionId}`}
          variant="warning"
          className="items-center py-1.5 has-data-[slot=alert-action]:pr-24"
        >
          <AlertTriangle aria-hidden="true" />
          <AlertTitle className="text-xs">{t("subagents.bar.approvalBanner", { role: rolePath })}</AlertTitle>
          <AlertAction className="top-1 right-2">
            <Button type="button" size="xs" onClick={() => onOpenSession(child.sessionId)}>
              {t("subagents.bar.goApprove")}
            </Button>
          </AlertAction>
        </Alert>
      ))}
    </>
  );
}

export interface SubagentHeaderProps extends ComposerHeaderProps {
  readonly t: Translate;
  readonly sessionsSource: Source<readonly SessionSummary[]>;
  readonly panesSource: Source<PanesState>;
  readonly subagentsSource: Source<readonly SubagentInfo[]>;
  readonly connectedSource: Source<boolean>;
  onOpenSession(sessionId: SessionId): void;
  onBackToParent(parentSessionId: SessionId, childSessionId: SessionId): void;
  onStopOne(sessionId: SessionId): Promise<void>;
  onStopAll(parentSessionId: SessionId): Promise<number>;
  onInspectWorktree(projectId: ProjectId, path: string, baseBranch?: string): Promise<ManagedWorktreeInspectResult>;
  onIntegrateWorktree(
    projectId: ProjectId,
    path: string,
    targetBranch: string | undefined,
    strategy: GitIntegrateStrategy,
  ): Promise<ManagedWorktreeIntegrateResult>;
  onCleanupWorktree(
    sessionId: SessionId,
    projectId: ProjectId,
    path: string,
    force: boolean,
    forceDeleteBranch?: boolean,
  ): Promise<void>;
}

/**
 * Attached top-tray entries (`composer.header`, order 20):
 * - Running subagents compact pills + stop-all action, sharing the same single row to the right of session stats
 *   and hidden completely once no subagent is running (completed subagents remain accessible in the Overview card).
 * - Standalone subagent back-breadcrumb and Worktree review/integrate/cleanup drawer as full-width rows when needed.
 */
export function SubagentHeader({
  target,
  layout,
  t,
  sessionsSource,
  panesSource,
  subagentsSource,
  connectedSource,
  onOpenSession,
  onBackToParent,
  onStopOne,
  onStopAll,
  onInspectWorktree,
  onIntegrateWorktree,
  onCleanupWorktree,
}: SubagentHeaderProps) {
  const sessions = useSyncExternalStore(sessionsSource.subscribe, sessionsSource.getSnapshot);
  const panes = useSyncExternalStore(panesSource.subscribe, panesSource.getSnapshot);
  const allSubagents = useSyncExternalStore(subagentsSource.subscribe, subagentsSource.getSnapshot);
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);
  const secondarySessionId = panes.secondary?.target?.kind === "session" ? panes.secondary.target.sessionId : null;
  const asideSessionId = panes.aside?.target?.kind === "session" ? panes.aside.target.sessionId : null;

  const [wtOpen, setWtOpen] = useState(false);
  const [wtInspect, setWtInspect] = useState<ManagedWorktreeInspectResult | null>(null);
  const [wtLoading, setWtLoading] = useState(false);
  const [wtStrategy, setWtStrategy] = useState<GitIntegrateStrategy>("squash");
  const [busy, setBusy] = useState(false);
  const inspectGenRef = useRef(0);

  const session = target.kind === "session" ? sessions.find((s) => s.id === target.sessionId) : undefined;
  const worktree = session?.worktree;
  const projectId = session?.projectId ?? null;

  const sessionId = target.kind === "session" ? target.sessionId : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset worktree drawer and invalidate in-flight inspect whenever session changes.
  useEffect(() => {
    inspectGenRef.current += 1;
    setWtOpen(false);
    setWtInspect(null);
    setWtLoading(false);
  }, [sessionId]);

  if (layout === "hero" || session === undefined) return null;

  const isSubagent = session.kind === "subagent" && session.parentSessionId !== undefined;
  const parentSession = isSubagent ? sessions.find((s) => s.id === session.parentSessionId) : undefined;
  const primarySessionId = panes.primary.target?.kind === "session" ? panes.primary.target.sessionId : null;
  const inSideViewBesideParent =
    isSubagent &&
    (asideSessionId === session.id ||
      (session.parentSessionId === primarySessionId && secondarySessionId === session.id));
  const showBackBreadcrumb = isSubagent && session.parentSessionId !== undefined && !inSideViewBesideParent;
  const children = allSubagents.filter((c) => c.parentSessionId === session.id);
  const runningChildren = children.filter((c) => c.status === "running" || c.status === "awaiting_approval");
  const finishedWorktreeChildren = children.filter(
    (c) => c.status !== "running" && c.status !== "awaiting_approval" && c.worktree !== undefined,
  );
  const showWorktree = worktree !== undefined && projectId !== null;
  const showStrip = runningChildren.length > 0 || finishedWorktreeChildren.length > 0;

  if (!showBackBreadcrumb && !showStrip && !showWorktree) return null;

  const loadInspect = async (): Promise<void> => {
    if (worktree === undefined || projectId === null) return;
    const gen = ++inspectGenRef.current;
    setWtLoading(true);
    try {
      const info = await onInspectWorktree(projectId, worktree.path, worktree.baseBranch);
      if (inspectGenRef.current !== gen) return;
      setWtInspect(info);
    } catch (error) {
      if (inspectGenRef.current !== gen) return;
      toast(t("subagents.worktree.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      if (inspectGenRef.current === gen) setWtLoading(false);
    }
  };

  const handleOpenChangeWorktree = (next: boolean): void => {
    setWtOpen(next);
    if (next) void loadInspect();
  };

  const handleIntegrate = async (cleanupAfter: boolean): Promise<void> => {
    if (worktree === undefined || projectId === null) return;
    setBusy(true);
    try {
      const res = await onIntegrateWorktree(projectId, worktree.path, worktree.baseBranch, wtStrategy);
      if (!res.ok) {
        toast(t("subagents.worktree.integrateConflict", { message: res.message }));
        return;
      }
      if (cleanupAfter) {
        try {
          // `patch` preserves uncommitted edits in the worktree directory (requires `force: true` to remove after applying);
          // `squash` / `cherry_pick` / `patch` leave a non-ancestor `sokami/*` branch that requires `git branch -D`.
          await onCleanupWorktree(session.id, projectId, worktree.path, wtStrategy === "patch", wtStrategy !== "merge");
          toast(t("subagents.worktree.integrateAndCleanupOk", { message: res.message }));
          setWtOpen(false);
          setWtInspect(null);
        } catch (cleanupError) {
          toast(
            t("subagents.worktree.integrateOkCleanupFailed", {
              message: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            }),
          );
          await loadInspect();
        }
        return;
      }
      toast(t("subagents.worktree.integrateOk", { message: res.message }));
      await loadInspect();
    } catch (error) {
      toast(t("subagents.worktree.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(false);
    }
  };

  const handleCleanup = async (force: boolean): Promise<void> => {
    if (worktree === undefined || projectId === null) return;
    setBusy(true);
    try {
      await onCleanupWorktree(session.id, projectId, worktree.path, force);
      toast(t("subagents.worktree.cleanupOk"));
      setWtOpen(false);
      setWtInspect(null);
    } catch (error) {
      toast(t("subagents.worktree.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {/* 1. Running child subagents & finished Worktree pills (compact strip beside session stats) */}
      {showStrip ? (
        <div data-subagent-strip className="flex min-w-0 flex-wrap items-center gap-1 text-xs">
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="inline-flex h-6 items-center gap-1 pr-0.5 text-muted-foreground select-none">
                  {runningChildren.length > 0 ? (
                    <Bot className="size-3.5 shrink-0" aria-hidden="true" />
                  ) : (
                    <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
                  )}
                  <span className="tabular-nums">
                    {runningChildren.length > 0 ? runningChildren.length : finishedWorktreeChildren.length}
                  </span>
                </span>
              }
            />
            <TooltipContent side="top">
              {runningChildren.length > 0
                ? t("subagents.bar.runningStrip", {
                    running: runningChildren.length,
                    total: children.length,
                  })
                : t("subagents.bar.worktreeStrip", { count: finishedWorktreeChildren.length })}
            </TooltipContent>
          </Tooltip>
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {runningChildren.slice(0, 4).map((child) => {
              const isInspecting = asideSessionId === child.sessionId || secondarySessionId === child.sessionId;
              return (
                <div
                  key={child.sessionId}
                  className={cn(
                    "inline-flex h-6 max-w-full min-w-0 items-center rounded-md border text-xs transition-colors",
                    isInspecting
                      ? "border-primary/40 bg-background text-foreground shadow-2xs"
                      : "border-border/75 bg-background/70 text-foreground/90 hover:border-border hover:bg-background hover:text-foreground",
                  )}
                >
                  <button
                    type="button"
                    data-subagent-pill={child.sessionId}
                    aria-pressed={isInspecting}
                    onClick={() => onOpenSession(child.sessionId)}
                    className="inline-flex h-full max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-l-md pr-1 pl-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {child.status === "running" ? (
                      <Spinner className="size-3 shrink-0" />
                    ) : (
                      <span className="size-1.5 shrink-0 rounded-full bg-warning animate-pulse" />
                    )}
                    <span className="truncate font-medium">{child.role}</span>
                    {child.worktree !== undefined ? (
                      <GitBranch className="size-2.5 shrink-0 text-muted-foreground" />
                    ) : null}
                  </button>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label={t("subagents.bar.stopOne", { role: child.role })}
                          disabled={!connected}
                          onClick={() => {
                            void onStopOne(child.sessionId).then(
                              () => {
                                toast(t("subagents.bar.stoppedOne", { role: child.role }));
                              },
                              (error) => {
                                toast.error(
                                  t("subagents.bar.stopOneFailed", {
                                    role: child.role,
                                    message: error instanceof Error ? error.message : String(error),
                                  }),
                                );
                              },
                            );
                          }}
                          className="inline-flex h-full w-5 shrink-0 cursor-pointer items-center justify-center rounded-r-md text-muted-foreground transition-colors outline-none hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
                        />
                      }
                    >
                      <X className="size-3" />
                    </TooltipTrigger>
                    <TooltipContent side="top">{t("subagents.bar.stopOne", { role: child.role })}</TooltipContent>
                  </Tooltip>
                </div>
              );
            })}
            {runningChildren.length > 4 ? (
              <span className="px-1 text-xs text-muted-foreground tabular-nums">+{runningChildren.length - 4}</span>
            ) : null}
            {finishedWorktreeChildren.slice(0, 3).map((child) => {
              const isInspecting = asideSessionId === child.sessionId || secondarySessionId === child.sessionId;
              return (
                <Tooltip key={child.sessionId}>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-subagent-worktree-pill={child.sessionId}
                        aria-pressed={isInspecting}
                        onClick={() => onOpenSession(child.sessionId)}
                        className={cn(
                          "inline-flex h-6 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-dashed px-2 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          isInspecting
                            ? "border-primary/50 bg-background text-foreground shadow-2xs"
                            : "border-border/75 bg-background/50 text-muted-foreground hover:border-border hover:bg-background hover:text-foreground",
                        )}
                      />
                    }
                  >
                    <GitBranch className="size-3 shrink-0" />
                    <span className="truncate font-medium">{child.role}</span>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {t("subagents.bar.worktreeReady", { branch: child.worktree?.branch ?? "" })}
                  </TooltipContent>
                </Tooltip>
              );
            })}
            {finishedWorktreeChildren.length > 3 ? (
              <span className="px-1 text-xs text-muted-foreground tabular-nums">
                +{finishedWorktreeChildren.length - 3}
              </span>
            ) : null}
          </div>
          {runningChildren.length > 0 ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("subagents.bar.stopAll")}
                    className="size-6 rounded-md text-muted-foreground hover:bg-background/70! hover:text-destructive"
                    disabled={!connected}
                    onClick={() => {
                      void onStopAll(session.id).then(
                        (count) => {
                          toast(t("subagents.bar.stoppedAll", { count }));
                        },
                        (error) => {
                          toast(
                            t("subagents.bar.stopAllFailed", {
                              message: error instanceof Error ? error.message : String(error),
                            }),
                          );
                        },
                      );
                    }}
                  />
                }
              >
                <Square className="size-3" />
              </TooltipTrigger>
              <TooltipContent side="top">{t("subagents.bar.stopAll")}</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      ) : null}

      {/* 2. Subagent child breadcrumb back to parent (shown when opened standalone, not beside parent) */}
      {showBackBreadcrumb && session.parentSessionId !== undefined ? (
        <div
          data-subagent-breadcrumb
          className="flex min-w-0 basis-full flex-wrap items-center gap-2 text-xs [&:not(:first-child)]:border-t [&:not(:first-child)]:border-border/55 [&:not(:first-child)]:pt-1.5"
        >
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-6 max-w-full min-w-0 gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground hover:bg-background/70! hover:text-foreground"
            onClick={() => {
              const pid = session.parentSessionId;
              if (pid !== undefined) onBackToParent(pid, session.id);
            }}
          >
            <ArrowLeft className="size-3.5 shrink-0" />
            <span className="truncate">
              {t("subagents.bar.backToParent")}
              {parentSession !== undefined && parentSession.title !== ""
                ? ` · ${parentSession.title.slice(0, 28)}`
                : ""}
            </span>
          </Button>
          <Badge variant="secondary" className="h-5 max-w-full min-w-0 gap-1 bg-background/70 font-normal">
            <SubagentOrb seed={session.id} className="size-3 shrink-0" />
            <span className="truncate">{t("subagents.bar.roleBadge", { role: session.agentRole ?? "worker" })}</span>
          </Badge>
        </div>
      ) : null}

      {/* 3. Worktree badge & review/integrate/cleanup drawer */}
      {showWorktree ? (
        <Collapsible
          data-subagent-worktree
          open={wtOpen}
          onOpenChange={handleOpenChangeWorktree}
          className="basis-full text-xs [&:not(:first-child)]:border-t [&:not(:first-child)]:border-border/55 [&:not(:first-child)]:pt-1.5"
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="inline-flex h-6 min-w-0 items-center gap-1.5 pl-1.5 font-mono text-foreground/85">
              <GitBranch className="size-3.5 shrink-0 text-primary" />
              <span className="truncate">{t("subagents.worktree.badge", { branch: worktree.branch })}</span>
            </div>
            <CollapsibleTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="h-6 rounded-md px-2 text-xs text-muted-foreground hover:bg-background/70! hover:text-foreground"
                  disabled={!connected}
                />
              }
            >
              <GitMerge className="size-3" />
              {wtOpen ? t("subagents.worktree.close") : t("subagents.worktree.manage")}
            </CollapsibleTrigger>
          </div>
          <CollapsibleContent className="-mx-2.5 -mb-1.5 mt-1.5 flex flex-col gap-2 border-t border-border/60 bg-background/50 px-3 py-2.5">
            {wtLoading ? (
              <div className="flex items-center gap-2 text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>{t("subagents.worktree.inspecting")}</span>
              </div>
            ) : wtInspect !== null ? (
              <>
                <p className="text-muted-foreground">
                  {t("subagents.worktree.summary", {
                    base: wtInspect.baseBranch,
                    ahead: wtInspect.aheadCount,
                    behind: wtInspect.behindCount,
                    dirty: wtInspect.dirtyCount,
                    untracked: wtInspect.untrackedCount,
                  })}
                </p>
                {wtInspect.changedFiles.length > 0 ? (
                  <div className="max-h-24 overflow-y-auto rounded border border-border bg-background p-1.5 font-mono text-xs">
                    {wtInspect.changedFiles.slice(0, 30).map((f) => (
                      <div key={f.path} className="truncate">
                        <span className="mr-1.5 text-muted-foreground">{f.status}</span>
                        {f.path}
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Select
                    items={[
                      { value: "squash", label: t("subagents.worktree.strategySquash") },
                      { value: "merge", label: t("subagents.worktree.strategyMerge") },
                      { value: "cherry_pick", label: t("subagents.worktree.strategyCherryPick") },
                      { value: "patch", label: t("subagents.worktree.strategyPatch") },
                    ]}
                    value={wtStrategy}
                    onValueChange={(value) => {
                      if (value === "squash" || value === "merge" || value === "cherry_pick" || value === "patch") {
                        setWtStrategy(value);
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={t("subagents.worktree.manage")} className="min-w-36 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="start" aria-label={t("subagents.worktree.manage")}>
                      <SelectItem value="squash">{t("subagents.worktree.strategySquash")}</SelectItem>
                      <SelectItem value="merge">{t("subagents.worktree.strategyMerge")}</SelectItem>
                      <SelectItem value="cherry_pick">{t("subagents.worktree.strategyCherryPick")}</SelectItem>
                      <SelectItem value="patch">{t("subagents.worktree.strategyPatch")}</SelectItem>
                    </SelectContent>
                  </Select>
                  {wtStrategy !== "patch" && wtInspect.dirtyCount === 0 && wtInspect.untrackedCount === 0 ? (
                    <Button
                      type="button"
                      size="xs"
                      disabled={busy || !connected}
                      onClick={() => void handleIntegrate(true)}
                    >
                      <GitMerge className="size-3" />
                      {t("subagents.worktree.integrateAndCleanup", { base: wtInspect.baseBranch })}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant={
                      wtStrategy !== "patch" && wtInspect.dirtyCount === 0 && wtInspect.untrackedCount === 0
                        ? "outline"
                        : "default"
                    }
                    size="xs"
                    disabled={busy || !connected}
                    onClick={() => void handleIntegrate(false)}
                  >
                    <GitMerge className="size-3" />
                    {t("subagents.worktree.integrate", { base: wtInspect.baseBranch })}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busy || !connected}
                    onClick={() => void handleCleanup(wtInspect.dirtyCount > 0 || wtInspect.untrackedCount > 0)}
                  >
                    <Trash2 className="size-3" />
                    {wtInspect.dirtyCount > 0 || wtInspect.untrackedCount > 0
                      ? t("subagents.worktree.forceCleanup")
                      : t("subagents.worktree.cleanup")}
                  </Button>
                </div>
              </>
            ) : null}
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </>
  );
}
