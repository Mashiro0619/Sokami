// Compact composer-top strip for Subagent breadcrumbs, approval bubbling, stop-all, and Worktree review/integrate/cleanup.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { ComposerNoticeProps } from "@sokami/desktop-composer";
import type { Translate } from "@sokami/desktop-i18n";
import type {
  GitIntegrateStrategy,
  ManagedWorktreeInspectResult,
  ManagedWorktreeIntegrateResult,
} from "@sokami/host-git/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { AlertTriangle, ArrowLeft, Bot, GitBranch, GitMerge, Square, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

export interface SubagentBarProps extends ComposerNoticeProps {
  readonly t: Translate;
  readonly sessionsSource: Source<readonly SessionSummary[]>;
  readonly subagentsSource: Source<readonly SubagentInfo[]>;
  readonly connectedSource: Source<boolean>;
  onOpenSession(sessionId: SessionId): void;
  onStopAll(parentSessionId: SessionId): Promise<number>;
  onInspectWorktree(projectId: ProjectId, path: string, baseBranch?: string): Promise<ManagedWorktreeInspectResult>;
  onIntegrateWorktree(
    projectId: ProjectId,
    path: string,
    targetBranch: string | undefined,
    strategy: GitIntegrateStrategy,
  ): Promise<ManagedWorktreeIntegrateResult>;
  onCleanupWorktree(sessionId: SessionId, projectId: ProjectId, path: string, force: boolean): Promise<void>;
}

export function SubagentBar({
  target,
  t,
  sessionsSource,
  subagentsSource,
  connectedSource,
  onOpenSession,
  onStopAll,
  onInspectWorktree,
  onIntegrateWorktree,
  onCleanupWorktree,
}: SubagentBarProps) {
  const sessions = useSyncExternalStore(sessionsSource.subscribe, sessionsSource.getSnapshot);
  const allSubagents = useSyncExternalStore(subagentsSource.subscribe, subagentsSource.getSnapshot);
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);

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

  if (session === undefined) return null;

  const isSubagent = session.kind === "subagent" && session.parentSessionId !== undefined;
  const parentSession = isSubagent ? sessions.find((s) => s.id === session.parentSessionId) : undefined;
  const children = allSubagents.filter((c) => c.parentSessionId === session.id);
  const runningChildren = children.filter((c) => c.status === "running" || c.status === "awaiting_approval");
  const waitingApproval = children.filter((c) => c.status === "awaiting_approval");

  if (!isSubagent && children.length === 0 && worktree === undefined) return null;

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

  const handleToggleWorktree = (): void => {
    const next = !wtOpen;
    setWtOpen(next);
    if (next) void loadInspect();
  };

  const handleIntegrate = async (): Promise<void> => {
    if (worktree === undefined || projectId === null) return;
    setBusy(true);
    try {
      const res = await onIntegrateWorktree(projectId, worktree.path, worktree.baseBranch, wtStrategy);
      if (res.ok) {
        toast(t("subagents.worktree.integrateOk", { message: res.message }));
        await loadInspect();
      } else {
        toast(t("subagents.worktree.integrateConflict", { message: res.message }));
      }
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
    <div className="mb-2 flex flex-col gap-1.5">
      {/* 1. Subagent child breadcrumb back to parent */}
      {isSubagent && session.parentSessionId !== undefined ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-1.5 text-xs">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => {
              const pid = session.parentSessionId;
              if (pid !== undefined) onOpenSession(pid);
            }}
          >
            <ArrowLeft className="size-3.5" />
            {t("subagents.bar.backToParent")}
            {parentSession !== undefined && parentSession.title !== "" ? ` · ${parentSession.title.slice(0, 28)}` : ""}
          </Button>
          <Badge variant="secondary" className="text-[10px]">
            <Bot className="mr-1 size-3" />
            {t("subagents.bar.roleBadge", { role: session.agentRole ?? "worker" })}
          </Badge>
        </div>
      ) : null}

      {/* 2. Bubbled approval alerts from child subagents */}
      {waitingApproval.map((child) => (
        <div
          key={`apr:${child.sessionId}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-1.5 text-xs"
        >
          <div className="flex items-center gap-2 font-medium text-warning">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span>{t("subagents.bar.approvalBanner", { role: child.role })}</span>
          </div>
          <Button type="button" size="xs" onClick={() => onOpenSession(child.sessionId)}>
            {t("subagents.bar.goApprove")}
          </Button>
        </div>
      ))}

      {/* 3. Parent session active/recent subagents strip + Stop All */}
      {children.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-xs">
          <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
            <Bot className="size-3.5" />
            <span>
              {t("subagents.bar.runningStrip", {
                running: runningChildren.length,
                total: children.length,
              })}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {children.slice(0, 6).map((child) => (
              <button
                key={child.sessionId}
                type="button"
                onClick={() => onOpenSession(child.sessionId)}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] hover:bg-accent"
              >
                {child.status === "running" ? (
                  <Spinner className="size-3" />
                ) : child.status === "awaiting_approval" ? (
                  <span className="size-1.5 rounded-full bg-warning animate-pulse" />
                ) : child.status === "failed" ? (
                  <span className="size-1.5 rounded-full bg-destructive" />
                ) : (
                  <span className="size-1.5 rounded-full bg-success" />
                )}
                <span className="font-medium">{child.role}</span>
                {child.worktree !== undefined ? <GitBranch className="size-2.5 text-muted-foreground" /> : null}
              </button>
            ))}
          </div>
          {runningChildren.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="ml-auto"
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
            >
              <Square className="size-3" />
              {t("subagents.bar.stopAll")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* 4. Worktree badge & review/integrate/cleanup drawer */}
      {worktree !== undefined && projectId !== null ? (
        <div className="rounded-lg border border-border bg-card text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
            <div className="flex items-center gap-1.5 font-mono">
              <GitBranch className="size-3.5 text-primary" />
              <span>{t("subagents.worktree.badge", { branch: worktree.branch })}</span>
            </div>
            <Button type="button" variant="outline" size="xs" disabled={!connected} onClick={handleToggleWorktree}>
              <GitMerge className="size-3" />
              {wtOpen ? t("subagents.worktree.close") : t("subagents.worktree.manage")}
            </Button>
          </div>
          {wtOpen ? (
            <div className="flex flex-col gap-2 border-t border-border bg-muted/20 px-3 py-2.5">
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
                    <div className="max-h-24 overflow-y-auto rounded border border-border bg-background p-1.5 font-mono text-[11px]">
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
                    <Button
                      type="button"
                      size="xs"
                      disabled={busy || !connected}
                      onClick={() => void handleIntegrate()}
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
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
