// Attached composer header rows for Subagent breadcrumbs, active/recent subagent pills, and Worktree drawer,
// plus urgent approval-bubbling Alerts registered into `composer.notice`.

import type { ProjectId, SessionId, WorktreeId } from "@sokami/contracts";
import type { ComposerHeaderProps, ComposerNoticeProps } from "@sokami/desktop-composer";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanesState } from "@sokami/desktop-sessions";
import type { SourceHook } from "@sokami/desktop-slots";
import type {
  GitIntegrateStrategy,
  ManagedWorktreeInspectResult,
  ManagedWorktreeIntegrateResult,
} from "@sokami/host-git/protocol";
import type { ExecutionStopReceipt, SessionSummary } from "@sokami/host-sessions/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";
import { Alert, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { ButtonGroup } from "@sokami/ui-desktop/components/button-group";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@sokami/ui-desktop/components/sheet";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { SubagentOrb } from "@sokami/ui-desktop/composed/subagent-orb";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { AlertTriangle, ArrowLeft, Bot, GitBranch, GitMerge, Square, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { collectDescendantWaitingApprovals } from "../helpers.ts";

export interface SubagentApprovalNoticeProps extends ComposerNoticeProps {
  readonly t: Translate;
  readonly useSubagents: SourceHook<readonly SubagentInfo[]>;
  onOpenSession(sessionId: SessionId): void;
}

/** Urgent warning banner in `composer.notice` when any descendant subagent is blocked waiting for user approval. */
export function SubagentApprovalNotice({ target, t, useSubagents, onOpenSession }: SubagentApprovalNoticeProps) {
  const allSubagents = useSubagents();
  if (target.kind !== "session") return null;

  const waitingApproval = collectDescendantWaitingApprovals(target.sessionId, allSubagents);
  if (waitingApproval.length === 0) return null;

  return (
    <>
      {waitingApproval.map(({ child, rolePath }) => (
        <Alert
          key={`apr:${child.sessionId}`}
          variant="warning"
          className="flex items-center justify-between gap-3 rounded-2xl px-3.5 py-2"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
            <AlertTitle className="min-w-0 text-xs font-normal leading-snug">
              {t("subagents.bar.approvalBanner", { role: rolePath })}
            </AlertTitle>
          </div>
          <Button
            type="button"
            size="xs"
            className="shrink-0 rounded-full"
            onClick={() => onOpenSession(child.sessionId)}
          >
            {t("subagents.bar.goApprove")}
          </Button>
        </Alert>
      ))}
    </>
  );
}

export interface SubagentHeaderProps extends ComposerHeaderProps {
  readonly t: Translate;
  readonly useSessions: SourceHook<readonly SessionSummary[]>;
  readonly usePanes: SourceHook<PanesState>;
  readonly useSubagents: SourceHook<readonly SubagentInfo[]>;
  readonly useConnected: SourceHook<boolean>;
  onOpenSession(sessionId: SessionId): void;
  onBackToParent(parentSessionId: SessionId, childSessionId: SessionId): void;
  onStopOne(sessionId: SessionId): Promise<void>;
  onStopAll(parentSessionId: SessionId): Promise<ExecutionStopReceipt>;
  onInspectWorktree(projectId: ProjectId, path: string, baseBranch?: string): Promise<ManagedWorktreeInspectResult>;
  onIntegrateWorktree(
    projectId: ProjectId,
    path: string,
    targetBranch: string | undefined,
    strategy: GitIntegrateStrategy,
  ): Promise<ManagedWorktreeIntegrateResult>;
  onReleaseWorktree(sessionId: SessionId, expectedWorktreeId: WorktreeId): Promise<void>;
  onCleanupWorktree(
    sessionId: SessionId,
    projectId: ProjectId,
    path: string,
    force: boolean,
    forceDeleteBranch?: boolean,
  ): Promise<{ readonly branchDeleted: boolean }>;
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
  useSessions,
  usePanes,
  useSubagents,
  useConnected,
  onOpenSession,
  onBackToParent,
  onStopOne,
  onStopAll,
  onInspectWorktree,
  onIntegrateWorktree,
  onCleanupWorktree,
  onReleaseWorktree,
}: SubagentHeaderProps) {
  const sessions = useSessions();
  const panes = usePanes();
  const allSubagents = useSubagents();
  const connected = useConnected();
  const secondarySessionId = panes.secondary?.target?.kind === "session" ? panes.secondary.target.sessionId : null;
  const asideSessionId = panes.aside?.target?.kind === "session" ? panes.aside.target.sessionId : null;

  const [wtOpen, setWtOpen] = useState(false);
  const [wtInspect, setWtInspect] = useState<ManagedWorktreeInspectResult | null>(null);
  const [wtLoading, setWtLoading] = useState(false);
  const wtLoadingSlow = useLasting(wtLoading);
  const [wtStrategy, setWtStrategy] = useState<GitIntegrateStrategy>("squash");
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [cleanupConfirm, setCleanupConfirm] = useState<{
    readonly force: boolean;
    readonly dirty: number;
    readonly untracked: number;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<SessionId>>(() => new Set());
  const [stoppingAll, setStoppingAll] = useState(false);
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
    setCleanupConfirm(null);
    setReleaseOpen(false);
  }, [sessionId, worktree?.id]);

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
    (c) =>
      c.status !== "running" &&
      c.status !== "awaiting_approval" &&
      c.worktree !== undefined &&
      c.worktree.inherited !== true,
  );
  const showWorktree = worktree !== undefined && projectId !== null;
  const sharing = worktree
    ? sessions.filter((other) => other.id !== session.id && other.worktree?.id === worktree.id)
    : [];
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
      toast.error(
        t("subagents.worktree.actionFailed", { message: error instanceof Error ? error.message : String(error) }),
      );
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
        toast.warning(t("subagents.worktree.integrateConflict", { message: res.message }));
        return;
      }
      if (cleanupAfter) {
        try {
          // `patch` preserves uncommitted edits in the worktree directory (requires `force: true` to remove after applying);
          // For non-ancestor results, ask the Host to pin the source commit before conditional branch deletion.
          const cleaned = await onCleanupWorktree(
            session.id,
            projectId,
            worktree.path,
            wtStrategy === "patch",
            wtStrategy !== "merge",
          );
          if (cleaned.branchDeleted) {
            toast(t("subagents.worktree.integrateAndCleanupOk", { message: res.message }));
          } else {
            toast.warning(t("subagents.worktree.integrateAndCleanupBranchKept", { message: res.message }));
          }
          setWtOpen(false);
          setWtInspect(null);
        } catch (cleanupError) {
          toast.warning(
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
      toast.error(
        t("subagents.worktree.actionFailed", { message: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCleanup = async (force: boolean): Promise<void> => {
    if (worktree === undefined || projectId === null) return;
    setBusy(true);
    try {
      const cleaned = await onCleanupWorktree(session.id, projectId, worktree.path, force, force);
      if (cleaned.branchDeleted) {
        toast(t("subagents.worktree.cleanupOk"));
      } else {
        toast.warning(t("subagents.worktree.cleanupBranchKept"));
      }
      setWtOpen(false);
      setWtInspect(null);
    } catch (error) {
      toast.error(
        t("subagents.worktree.actionFailed", { message: error instanceof Error ? error.message : String(error) }),
      );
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
              const isStopping = stoppingAll || stoppingIds.has(child.sessionId);
              return (
                <ButtonGroup key={child.sessionId} className="max-w-full min-w-0">
                  <Button
                    type="button"
                    variant={isInspecting ? "outline-solid" : "outline"}
                    size="xs"
                    data-subagent-pill={child.sessionId}
                    aria-pressed={isInspecting}
                    onClick={() => onOpenSession(child.sessionId)}
                    className={cn(
                      "h-6 max-w-44 min-w-0 gap-1.5 pr-1.5 pl-2 font-medium",
                      isInspecting
                        ? "border-primary/40 text-foreground shadow-2xs"
                        : "bg-background/70 text-foreground/90 hover:bg-background hover:text-foreground",
                    )}
                  >
                    {child.status === "running" ? (
                      <Spinner className="size-3 shrink-0" />
                    ) : (
                      <span className="size-1.5 shrink-0 rounded-full bg-warning animate-pulse" aria-hidden="true" />
                    )}
                    <span className="truncate">{child.role}</span>
                    {child.worktree !== undefined ? (
                      <GitBranch className="size-2.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    ) : null}
                  </Button>
                  <IconActionButton
                    tooltip={t("subagents.bar.stopOne", { role: child.role })}
                    side="top"
                    variant={isInspecting ? "outline-solid" : "outline"}
                    size="icon-xs"
                    wrapDisabledTooltip={false}
                    disabled={!connected || isStopping}
                    className={cn(
                      "size-6 text-muted-foreground hover:text-destructive",
                      isInspecting ? "border-primary/40" : "bg-background/70 hover:bg-background",
                    )}
                    onClick={() => {
                      if (stoppingAll || stoppingIds.has(child.sessionId)) return;
                      setStoppingIds((prev) => {
                        const next = new Set(prev);
                        next.add(child.sessionId);
                        return next;
                      });
                      void onStopOne(child.sessionId)
                        .then(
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
                        )
                        .finally(() => {
                          setStoppingIds((prev) => {
                            const next = new Set(prev);
                            next.delete(child.sessionId);
                            return next;
                          });
                        });
                    }}
                  >
                    <X className="size-3" />
                  </IconActionButton>
                </ButtonGroup>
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
                      <Button
                        type="button"
                        variant={isInspecting ? "outline-solid" : "outline"}
                        size="xs"
                        data-subagent-worktree-pill={child.sessionId}
                        aria-pressed={isInspecting}
                        onClick={() => onOpenSession(child.sessionId)}
                        className={cn(
                          "h-6 max-w-44 min-w-0 gap-1.5 border-dashed px-2 font-medium",
                          isInspecting
                            ? "border-primary/50 text-foreground shadow-2xs"
                            : "bg-background/50 text-muted-foreground hover:bg-background hover:text-foreground",
                        )}
                      />
                    }
                  >
                    <GitBranch className="size-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{child.role}</span>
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
            <IconActionButton
              tooltip={t("subagents.bar.stopAll")}
              side="top"
              size="icon-xs"
              className="size-6 rounded-md text-muted-foreground hover:bg-accent hover:text-destructive"
              disabled={!connected || stoppingAll}
              onClick={() => {
                if (stoppingAll) return;
                setStoppingAll(true);
                void onStopAll(session.id)
                  .then(
                    ({ results }) => {
                      const count = results.filter((r) => r.state === "stopped").length;
                      const failed = results.filter((r) => r.state === "failed" || r.state === "unconfirmed");
                      if (failed.length)
                        toast.warning(t("subagents.bar.stopPartial", { count, failed: failed.length }), {
                          description: failed.map((r) => [r.id, r.reason].join(" · ")).join("\n"),
                        });
                      else toast(t("subagents.bar.stoppedAll", { count }));
                    },
                    (error) => {
                      toast.error(
                        t("subagents.bar.stopAllFailed", {
                          message: error instanceof Error ? error.message : String(error),
                        }),
                      );
                    },
                  )
                  .finally(() => setStoppingAll(false));
              }}
            >
              <Square className="size-3" />
            </IconActionButton>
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
            className="h-6 max-w-full min-w-0 gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => {
              const pid = session.parentSessionId;
              if (pid !== undefined) onBackToParent(pid, session.id);
            }}
          >
            <ArrowLeft className="size-3.5 shrink-0" />
            <span className="truncate">
              {t("subagents.bar.backToParent")}
              {parentSession !== undefined && parentSession.title !== "" ? ` · ${parentSession.title}` : ""}
            </span>
          </Button>
          <Badge variant="secondary" className="h-5 max-w-full min-w-0 gap-1 bg-background/70 font-normal">
            <SubagentOrb seed={session.id} className="size-3 shrink-0" />
            <span className="truncate">{t("subagents.bar.roleBadge", { role: session.agentRole ?? "worker" })}</span>
          </Badge>
        </div>
      ) : null}

      {/* 3. Worktree badge & review/integrate/cleanup Sheet drawer */}
      {showWorktree ? (
        <div
          data-subagent-worktree
          className="basis-full text-xs [&:not(:first-child)]:border-t [&:not(:first-child)]:border-border/55 [&:not(:first-child)]:pt-1.5"
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="inline-flex h-6 min-w-0 items-center gap-1.5 pl-1.5 font-mono text-foreground/85">
              <GitBranch className="size-3.5 shrink-0 text-primary" />
              <span className="truncate" title={worktree.path}>
                {t(worktree.inherited ? "subagents.worktree.borrowed" : "subagents.worktree.badge", {
                  branch: worktree.branch,
                })}
              </span>
            </div>
            {worktree.inherited ? (
              isSubagent ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={!connected || busy || session.lastTurn?.status === "running"}
                  onClick={() => setReleaseOpen(true)}
                >
                  {t("subagents.worktree.release")}
                </Button>
              )
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="h-6 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
                disabled={!connected}
                onClick={() => handleOpenChangeWorktree(!wtOpen)}
              >
                <GitMerge className="size-3" />
                {wtOpen ? t("subagents.worktree.close") : t("subagents.worktree.manage")}
              </Button>
            )}
          </div>
          <div className="min-w-0 truncate px-1.5 font-mono text-muted-foreground" title={worktree.path}>
            {worktree.path}
          </div>
          {sharing.length > 0 ? (
            <div
              className="truncate px-1.5 text-muted-foreground"
              title={sharing.map((item) => item.title || item.id).join("\n")}
            >
              {t("subagents.worktree.sharing", {
                count: sharing.length,
                names: sharing.map((item) => item.title || item.id).join(", "),
              })}
            </div>
          ) : null}
          <ConfirmDialog
            open={releaseOpen}
            onOpenChange={setReleaseOpen}
            title={t("subagents.worktree.releaseTitle")}
            description={t("subagents.worktree.releaseBody", { branch: worktree.branch })}
            cancelLabel={t("subagents.worktree.cleanupConfirmCancel")}
            confirmLabel={t("subagents.worktree.release")}
            busy={busy}
            onConfirm={async () => {
              setBusy(true);
              try {
                await onReleaseWorktree(session.id, worktree.id);
                setReleaseOpen(false);
              } catch (error) {
                toast.error(
                  t("subagents.worktree.actionFailed", {
                    message: error instanceof Error ? error.message : String(error),
                  }),
                );
              } finally {
                setBusy(false);
              }
            }}
          />

          <Sheet open={wtOpen} onOpenChange={handleOpenChangeWorktree}>
            <SheetContent
              side="right"
              modal
              showCloseButton
              closeLabel={t("subagents.worktree.close")}
              className="w-[420px] max-w-[calc(100vw-3rem)] gap-0 p-0 sm:max-w-[440px]"
            >
              <SheetHeader className="border-b border-border pr-12">
                <SheetTitle className="flex items-center gap-2 text-sm">
                  <GitBranch className="size-4 shrink-0 text-primary" aria-hidden="true" />
                  <span>{t("subagents.worktree.sheetTitle")}</span>
                </SheetTitle>
                <SheetDescription className="truncate font-mono text-xs">{worktree.branch}</SheetDescription>
              </SheetHeader>

              <ScrollArea className="min-h-0 flex-1">
                <div className="flex flex-col gap-3 p-4 text-xs">
                  {wtLoading ? (
                    wtLoadingSlow ? (
                      <div className="flex items-center gap-2 py-6 text-muted-foreground" role="status">
                        <Spinner className="size-3.5" />
                        <span>{t("subagents.worktree.inspecting")}</span>
                      </div>
                    ) : null
                  ) : wtInspect !== null ? (
                    <>
                      <p className="leading-relaxed text-muted-foreground">
                        {t("subagents.worktree.summary", {
                          base: wtInspect.baseBranch,
                          ahead: wtInspect.aheadCount,
                          behind: wtInspect.behindCount,
                          dirty: wtInspect.dirtyCount,
                          untracked: wtInspect.untrackedCount,
                        })}
                      </p>
                      {wtInspect.changedFiles.length > 0 ? (
                        <div className="flex flex-col gap-1.5">
                          <span className="font-medium text-muted-foreground">
                            {t("subagents.worktree.changedFiles", { count: wtInspect.changedFiles.length })}
                          </span>
                          <div className="rounded-lg border border-border bg-muted/40 p-2 font-mono text-xs">
                            {wtInspect.changedFiles.slice(0, 100).map((f) => (
                              <div key={f.path} className="truncate py-0.5">
                                <span className="mr-2 inline-block w-4 text-muted-foreground">{f.status}</span>
                                {f.path}
                              </div>
                            ))}
                            {wtInspect.changedFiles.length > 100 ? (
                              <div className="mt-1 border-t border-border/60 pt-1 font-sans text-muted-foreground">
                                {t("subagents.worktree.moreFiles", { count: wtInspect.changedFiles.length - 100 })}
                              </div>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </ScrollArea>

              {wtInspect !== null && !wtLoading ? (
                <SheetFooter className="border-t border-border bg-muted/30">
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t("subagents.worktree.strategyLabel")}
                    </span>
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
                      <SelectTrigger
                        size="sm"
                        surface="background"
                        aria-label={t("subagents.worktree.strategyLabel")}
                        className="w-full text-xs"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent align="start" aria-label={t("subagents.worktree.strategyLabel")}>
                        <SelectItem value="squash">{t("subagents.worktree.strategySquash")}</SelectItem>
                        <SelectItem value="merge">{t("subagents.worktree.strategyMerge")}</SelectItem>
                        <SelectItem value="cherry_pick">{t("subagents.worktree.strategyCherryPick")}</SelectItem>
                        <SelectItem value="patch">{t("subagents.worktree.strategyPatch")}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {sharing.length === 0 &&
                    wtStrategy !== "patch" &&
                    wtInspect.dirtyCount === 0 &&
                    wtInspect.untrackedCount === 0 ? (
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy || !connected}
                        onClick={() => void handleIntegrate(true)}
                      >
                        <GitMerge className="size-3.5" />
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
                      size="sm"
                      disabled={busy || !connected}
                      onClick={() => void handleIntegrate(false)}
                    >
                      <GitMerge className="size-3.5" />
                      {t("subagents.worktree.integrate", { base: wtInspect.baseBranch })}
                    </Button>
                    <Button
                      type="button"
                      variant={
                        wtInspect.dirtyCount > 0 || wtInspect.untrackedCount > 0 ? "destructive-solid" : "destructive"
                      }
                      size="sm"
                      disabled={busy || !connected || sharing.length > 0}
                      onClick={() =>
                        setCleanupConfirm({
                          force: wtInspect.dirtyCount > 0 || wtInspect.untrackedCount > 0,
                          dirty: wtInspect.dirtyCount,
                          untracked: wtInspect.untrackedCount,
                        })
                      }
                    >
                      <Trash2 className="size-3.5" />
                      {wtInspect.dirtyCount > 0 || wtInspect.untrackedCount > 0
                        ? t("subagents.worktree.forceCleanup")
                        : t("subagents.worktree.cleanup")}
                    </Button>
                  </div>
                </SheetFooter>
              ) : null}
            </SheetContent>
          </Sheet>

          <ConfirmDialog
            open={cleanupConfirm !== null}
            onOpenChange={(open) => {
              if (!open) setCleanupConfirm(null);
            }}
            title={
              cleanupConfirm?.force
                ? t("subagents.worktree.forceCleanupConfirmTitle")
                : t("subagents.worktree.cleanupConfirmTitle")
            }
            description={
              cleanupConfirm?.force
                ? t("subagents.worktree.forceCleanupConfirmBody", {
                    branch: worktree.branch,
                    dirty: cleanupConfirm.dirty,
                    untracked: cleanupConfirm.untracked,
                  })
                : t("subagents.worktree.cleanupConfirmBody", { branch: worktree.branch })
            }
            cancelLabel={t("subagents.worktree.cleanupConfirmCancel")}
            confirmLabel={
              cleanupConfirm?.force ? t("subagents.worktree.forceCleanup") : t("subagents.worktree.cleanup")
            }
            confirmVariant={cleanupConfirm?.force ? "destructive-solid" : "destructive"}
            busy={busy}
            onConfirm={() => {
              if (cleanupConfirm === null) return;
              return handleCleanup(cleanupConfirm.force);
            }}
          />
        </div>
      ) : null}
    </>
  );
}
