// Git workbench tab: changes staging (per-file & per-hunk), AI commit message, branches, remotes, and worktrees.

import type { ProjectId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type {
  GitBranchesResult,
  GitDiffResult,
  GitFileEntry,
  GitStatusResult,
  GitWorktreeInfo,
} from "@sokami/host-git/protocol";
import type { Source } from "@sokami/store";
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Tabs, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { DiffView, type DiffViewMode } from "@sokami/ui-desktop/composed/diff-view";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Columns2,
  Download,
  ExternalLink,
  FolderGit2,
  GitBranch,
  Minus,
  Plus,
  RefreshCw,
  Rows2,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  combineUnstagedEntries,
  countGitChanges,
  formatGitError,
  resolveSelectedGitFile,
  type SelectedGitFile,
  sortBranches,
  statusColorClass,
  statusLabel,
  statusLetter,
} from "../helpers.ts";

type GitSubView = "changes" | "branches" | "worktrees";

export interface GitPanelActions {
  status(projectId: ProjectId): Promise<GitStatusResult>;
  diff(projectId: ProjectId, path: string, staged: boolean): Promise<GitDiffResult>;
  stage(projectId: ProjectId, options: { paths?: string[]; all?: boolean }): Promise<void>;
  unstage(projectId: ProjectId, options: { paths?: string[]; all?: boolean }): Promise<void>;
  stageHunk(projectId: ProjectId, path: string, hunkIndex: number, hunkHash: string): Promise<void>;
  unstageHunk(projectId: ProjectId, path: string, hunkIndex: number, hunkHash: string): Promise<void>;
  discardHunk(projectId: ProjectId, path: string, hunkIndex: number, hunkHash: string): Promise<void>;
  discard(projectId: ProjectId, paths: string[]): Promise<void>;
  generateCommitMessage(projectId: ProjectId): Promise<string>;
  commit(projectId: ProjectId, message: string): Promise<{ sha: string; summary: string }>;
  branches(projectId: ProjectId): Promise<GitBranchesResult>;
  checkout(projectId: ProjectId, branch: string): Promise<void>;
  createBranch(projectId: ProjectId, name: string, checkout?: boolean): Promise<void>;
  fetch(projectId: ProjectId): Promise<string>;
  pull(projectId: ProjectId): Promise<string>;
  push(projectId: ProjectId, setUpstream?: boolean): Promise<string>;
  worktrees(projectId: ProjectId): Promise<readonly GitWorktreeInfo[]>;
  createWorktree(
    projectId: ProjectId,
    input: { path: string; branch: string; createBranch?: boolean; registerAsProject?: boolean },
  ): Promise<{ path: string; projectId?: ProjectId }>;
  removeWorktree(projectId: ProjectId, path: string, force?: boolean): Promise<void>;
  openInEditor(projectId: ProjectId, relPath: string): void;
}

export interface GitPanelTabDeps {
  readonly connectionSource: Source<ConnectionState>;
  readonly refreshVersionsSource: Source<Readonly<Record<string, number>>>;
  readonly t: Translate;
  readonly actions: GitPanelActions;
}

export type GitPanelTabProps = PanelTabComponentProps & {
  readonly deps: GitPanelTabDeps;
};

interface FileRowProps {
  readonly entry: GitFileEntry;
  readonly staged: boolean;
  readonly selected: boolean;
  readonly busy: boolean;
  readonly connected: boolean;
  readonly t: Translate;
  onSelect(): void;
  onToggleStage(): void;
  onDiscard?(): void;
  onOpenEditor(): void;
}

function GitFileRow({
  entry,
  staged,
  selected,
  busy,
  connected,
  t,
  onSelect,
  onToggleStage,
  onDiscard,
  onOpenEditor,
}: FileRowProps) {
  const letter = statusLetter(entry.status);
  const label = statusLabel(t, entry.status);
  return (
    <div
      data-git-file={entry.path}
      data-git-staged={staged ? "true" : "false"}
      className={cn(
        "group/row flex items-center gap-1 rounded-md px-1.5 py-1 text-xs transition-colors",
        selected ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none focus-visible:underline"
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                className={cn(
                  "w-3.5 shrink-0 text-center font-mono text-xs font-semibold",
                  statusColorClass(entry.status),
                )}
              />
            }
          >
            {letter}
          </TooltipTrigger>
          <TooltipContent>{label}</TooltipContent>
        </Tooltip>
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{entry.path}</span>
      </button>

      <div className="flex shrink-0 items-center gap-0.5 opacity-85 group-hover/row:opacity-100">
        {entry.status !== "deleted" ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="size-5"
                  aria-label={t("git.action.openFile")}
                  onClick={onOpenEditor}
                />
              }
            >
              <ExternalLink className="size-3" />
            </TooltipTrigger>
            <TooltipContent>{t("git.action.openFile")}</TooltipContent>
          </Tooltip>
        ) : null}
        {!staged && onDiscard !== undefined ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="size-5 text-muted-foreground hover:text-destructive"
                  disabled={!connected || busy}
                  aria-label={t("git.action.discardFile")}
                  onClick={onDiscard}
                />
              }
            >
              <Undo2 className="size-3" />
            </TooltipTrigger>
            <TooltipContent>{t("git.action.discardFile")}</TooltipContent>
          </Tooltip>
        ) : null}
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="size-5"
                disabled={!connected || busy}
                aria-label={staged ? t("git.action.unstageFile") : t("git.action.stageFile")}
                onClick={onToggleStage}
              />
            }
          >
            {staged ? <Minus className="size-3" /> : <Plus className="size-3" />}
          </TooltipTrigger>
          <TooltipContent>{staged ? t("git.action.unstageFile") : t("git.action.stageFile")}</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

export function GitPanelTab({ scope, active, updateTab, deps }: GitPanelTabProps) {
  const { connectionSource, refreshVersionsSource, t, actions } = deps;
  const connection = useSyncExternalStore(connectionSource.subscribe, connectionSource.getSnapshot);
  const connected = connection.state === "connected";
  const refreshVersions = useSyncExternalStore(refreshVersionsSource.subscribe, refreshVersionsSource.getSnapshot);
  const projectId = scope.projectId;
  const refreshVersion = projectId === null ? 0 : (refreshVersions[projectId] ?? 0) + (refreshVersions["*"] ?? 0);

  const [subView, setSubView] = useState<GitSubView>("changes");
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [branchesData, setBranchesData] = useState<GitBranchesResult | null>(null);
  const [worktreesList, setWorktreesList] = useState<readonly GitWorktreeInfo[]>([]);
  const [selectedFile, setSelectedFile] = useState<SelectedGitFile | null>(null);
  const [diffResult, setDiffResult] = useState<GitDiffResult | null>(null);
  const [diffMode, setDiffMode] = useState<DiffViewMode>("unified");
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [commitMessage, setCommitMessage] = useState("");
  const [generatingMessage, setGeneratingMessage] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [discardTarget, setDiscardTarget] = useState<string | null>(null);
  const [discardHunkTarget, setDiscardHunkTarget] = useState<{
    readonly path: string;
    readonly hunkIndex: number;
    readonly hunkHash: string;
  } | null>(null);
  const [removeWorktreeTarget, setRemoveWorktreeTarget] = useState<string | null>(null);
  const [forceRemoveWorktree, setForceRemoveWorktree] = useState(false);

  // Create worktree dialog state.
  const [createWtOpen, setCreateWtOpen] = useState(false);
  const [wtPath, setWtPath] = useState("");
  const [wtBranch, setWtBranch] = useState("");
  const [wtCreateBranch, setWtCreateBranch] = useState(true);
  const [wtRegisterProject, setWtRegisterProject] = useState(true);

  const updateTabRef = useRef(updateTab);
  updateTabRef.current = updateTab;
  const lastBadgeRef = useRef<number | undefined>(undefined);
  const loadedProjectRef = useRef<ProjectId | null>(null);
  const statusSeqRef = useRef(0);
  const diffSeqRef = useRef(0);

  const loadStatusAndBranches = useCallback(async () => {
    if (projectId === null || !connected) return;
    const seq = ++statusSeqRef.current;
    setLoadingStatus(true);
    try {
      const [nextStatus, nextBranches, nextWorktrees] = await Promise.all([
        actions.status(projectId),
        actions.branches(projectId).catch(() => null),
        actions.worktrees(projectId).catch(() => []),
      ]);
      if (seq !== statusSeqRef.current) return;
      setStatus(nextStatus);
      setSelectedFile((prev) => resolveSelectedGitFile(prev, nextStatus));

      const nextBadge = countGitChanges(nextStatus);
      const badgeValue = nextBadge > 0 ? nextBadge : undefined;
      if (lastBadgeRef.current !== badgeValue) {
        lastBadgeRef.current = badgeValue;
        updateTabRef.current({ ...(badgeValue !== undefined ? { badge: badgeValue } : { badge: 0 }) });
      }

      if (nextStatus.isRepo) {
        if (nextBranches !== null) setBranchesData(nextBranches);
        setWorktreesList(nextWorktrees);
      } else {
        setBranchesData(null);
        setWorktreesList([]);
      }
    } catch (error) {
      if (seq === statusSeqRef.current) {
        toast.error(formatGitError(t, error));
      }
    } finally {
      if (seq === statusSeqRef.current) setLoadingStatus(false);
    }
  }, [actions, connected, projectId, t]);

  // Immediately reset stale repo state & drafts whenever switching projects so Project A never bleeds into Project B.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional full state reset on project switch.
  useEffect(() => {
    statusSeqRef.current += 1;
    diffSeqRef.current += 1;
    loadedProjectRef.current = null;
    setStatus(null);
    setBranchesData(null);
    setWorktreesList([]);
    setSelectedFile(null);
    setDiffResult(null);
    setCommitMessage("");
    setNewBranchName("");
    setLoadingStatus(false);
    setLoadingDiff(false);
    if (lastBadgeRef.current !== undefined) {
      lastBadgeRef.current = undefined;
      updateTabRef.current({ badge: 0 });
    }
  }, [projectId]);

  // Refresh on mount, project switch, reconnect, tab activation, or workspace/changes notifications.
  useEffect(() => {
    if (projectId === null || !connected) return;
    void refreshVersion;
    if (active || loadedProjectRef.current !== projectId) {
      loadedProjectRef.current = projectId;
      void loadStatusAndBranches();
    }
  }, [active, connected, loadStatusAndBranches, projectId, refreshVersion]);

  // Load diff whenever selected file or status changes.
  useEffect(() => {
    if (projectId === null || !connected || selectedFile === null || status === null || !status.isRepo) {
      setDiffResult(null);
      return;
    }
    const seq = ++diffSeqRef.current;
    setLoadingDiff(true);
    void actions
      .diff(projectId, selectedFile.path, selectedFile.staged)
      .then((res) => {
        if (seq === diffSeqRef.current) setDiffResult(res);
      })
      .catch((error: unknown) => {
        if (seq === diffSeqRef.current) {
          setDiffResult(null);
          toast.error(formatGitError(t, error));
        }
      })
      .finally(() => {
        if (seq === diffSeqRef.current) setLoadingDiff(false);
      });
  }, [actions, connected, projectId, selectedFile, status, t]);

  const unstagedEntries = useMemo(() => (status !== null ? combineUnstagedEntries(status) : []), [status]);
  const sortedBranches = useMemo(
    () => (branchesData !== null ? sortBranches(branchesData.branches) : []),
    [branchesData],
  );

  const runAction = async (key: string, fn: () => Promise<void>, successToast?: string): Promise<void> => {
    if (busyAction !== null) return;
    setBusyAction(key);
    try {
      await fn();
      if (successToast !== undefined) toast(successToast);
      await loadStatusAndBranches();
    } catch (error) {
      toast.error(formatGitError(t, error));
      const data =
        typeof error === "object" && error !== null && "data" in error
          ? (error.data as { code?: unknown } | undefined)
          : undefined;
      if (data?.code === "git.stale_hunk") {
        await loadStatusAndBranches();
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleGenerateMessage = async (): Promise<void> => {
    if (projectId === null || !connected || generatingMessage) return;
    setGeneratingMessage(true);
    try {
      const msg = (await actions.generateCommitMessage(projectId)).trim();
      if (msg === "") {
        toast.error(t("git.error.emptyCommitMessage"));
        return;
      }
      setCommitMessage(msg);
      toast(t("git.toast.generated"));
    } catch (error) {
      toast.error(formatGitError(t, error));
    } finally {
      setGeneratingMessage(false);
    }
  };

  const handleCommit = async (): Promise<void> => {
    if (projectId === null || !connected || commitMessage.trim() === "") return;
    await runAction("commit", async () => {
      const result = await actions.commit(projectId, commitMessage.trim());
      setCommitMessage("");
      toast(t("git.toast.committed", { summary: `${result.sha} ${result.summary}` }));
    });
  };

  const handleCreateBranch = async (): Promise<void> => {
    const trimmed = newBranchName.trim();
    if (projectId === null || !connected || trimmed === "") return;
    await runAction(
      "createBranch",
      async () => {
        await actions.createBranch(projectId, trimmed, true);
        setNewBranchName("");
      },
      t("git.toast.branchCreated", { branch: trimmed }),
    );
  };

  const handleCreateWorktree = async (): Promise<void> => {
    const p = wtPath.trim();
    const b = wtBranch.trim();
    if (projectId === null || !connected || p === "" || b === "") return;
    await runAction("createWorktree", async () => {
      const res = await actions.createWorktree(projectId, {
        path: p,
        branch: b,
        createBranch: wtCreateBranch,
        registerAsProject: wtRegisterProject,
      });
      setCreateWtOpen(false);
      setWtPath("");
      setWtBranch("");
      toast(t("git.toast.worktreeCreated", { path: res.path }));
    });
  };

  if (projectId === null) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <GitBranch />
            </EmptyMedia>
            <EmptyTitle>{t("git.empty.noProjectTitle")}</EmptyTitle>
            <EmptyDescription>{t("git.empty.noProjectDesc")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  if (status !== null && !status.isRepo) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <GitBranch />
            </EmptyMedia>
            <EmptyTitle>{t("git.empty.notRepoTitle")}</EmptyTitle>
            <EmptyDescription>{t("git.empty.notRepoDesc")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const hasStaged = (status?.staged.length ?? 0) > 0;
  const totalChanges = countGitChanges(status);
  const currentBranchLabel =
    status === null
      ? "…"
      : status.detached
        ? t("git.branch.detached", { sha: status.headSha?.slice(0, 7) ?? "HEAD" })
        : status.branch;

  return (
    <div data-slot="git-panel" className="flex h-full min-h-0 flex-col bg-background">
      {/* Top branch & remote toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
          {sortedBranches.length > 0 && status !== null && !status.detached ? (
            <Select
              value={status.branch}
              disabled={!connected || busyAction !== null}
              onValueChange={(branch) => {
                if (branch === null || branch === status.branch) return;
                void runAction(
                  "checkout",
                  () => actions.checkout(projectId, branch),
                  t("git.toast.checkedOut", { branch }),
                );
              }}
            >
              <SelectTrigger size="sm" className="h-7 max-w-44 text-xs font-medium">
                <SelectValue>{currentBranchLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {sortedBranches.map((branch) => (
                  <SelectItem key={branch.name} value={branch.name}>
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <span className="truncate font-mono text-xs font-medium text-foreground">{currentBranchLabel}</span>
          )}

          {status !== null && (status.ahead > 0 || status.behind > 0) ? (
            <Badge variant="secondary" className="gap-1 px-1.5 font-mono tabular-nums">
              {status.ahead > 0 ? (
                <span className="inline-flex items-center gap-0.5">
                  <ArrowUp className="size-2.5" />
                  {status.ahead}
                </span>
              ) : null}
              {status.behind > 0 ? (
                <span className="inline-flex items-center gap-0.5">
                  <ArrowDown className="size-2.5" />
                  {status.behind}
                </span>
              ) : null}
            </Badge>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={!connected || busyAction !== null}
                  onClick={() =>
                    void runAction("fetch", () => actions.fetch(projectId).then(() => {}), t("git.toast.fetchDone"))
                  }
                />
              }
            >
              <Download className="size-3" />
              <span>{t("git.remote.fetch")}</span>
            </TooltipTrigger>
            <TooltipContent>{t("git.remote.fetch")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={!connected || busyAction !== null}
                  onClick={() =>
                    void runAction("pull", () => actions.pull(projectId).then(() => {}), t("git.toast.pullDone"))
                  }
                />
              }
            >
              <ArrowDown className="size-3" />
              <span>{t("git.remote.pull")}</span>
            </TooltipTrigger>
            <TooltipContent>{t("git.remote.pull")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={!connected || busyAction !== null}
                  onClick={() =>
                    void runAction(
                      "push",
                      () => actions.push(projectId, status?.upstream === undefined).then(() => {}),
                      t("git.toast.pushDone"),
                    )
                  }
                />
              }
            >
              <Upload className="size-3" />
              <span>{t("git.remote.push")}</span>
            </TooltipTrigger>
            <TooltipContent>{t("git.remote.push")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={!connected || loadingStatus}
                  aria-label={t("git.remote.refresh")}
                  onClick={() => void loadStatusAndBranches()}
                />
              }
            >
              <RefreshCw className={cn("size-3.5", loadingStatus && "animate-spin")} />
            </TooltipTrigger>
            <TooltipContent>{t("git.remote.refresh")}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Sub-view navigation tabs */}
      <div className="flex shrink-0 items-center border-b border-border bg-muted/20 px-3 py-1.5">
        <Tabs
          value={subView}
          onValueChange={(next) => {
            if (next === "changes" || next === "branches" || next === "worktrees") setSubView(next);
          }}
          className="gap-0"
        >
          <TabsList className="h-7!">
            {(
              [
                { id: "changes", label: t("git.tab.changes"), count: totalChanges },
                { id: "branches", label: t("git.tab.branches"), count: sortedBranches.length },
                { id: "worktrees", label: t("git.tab.worktrees"), count: worktreesList.length },
              ] as const
            ).map((item) => (
              <TabsTrigger key={item.id} value={item.id} data-git-subtab={item.id} className="gap-1.5 px-2 text-xs">
                <span>{item.label}</span>
                {item.count > 0 ? (
                  <Badge variant="secondary" className="px-1.5 font-mono tabular-nums">
                    {item.count}
                  </Badge>
                ) : null}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>

      {/* Sub-view 1: Changes */}
      {subView === "changes" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Commit composer */}
          <div className="shrink-0 space-y-2 border-b border-border px-3 py-2.5">
            <Textarea
              value={commitMessage}
              onChange={(event) => setCommitMessage(event.target.value)}
              onKeyDown={(event) => {
                if (
                  (event.ctrlKey || event.metaKey) &&
                  event.key === "Enter" &&
                  hasStaged &&
                  commitMessage.trim() !== ""
                ) {
                  event.preventDefault();
                  void handleCommit();
                }
              }}
              placeholder={t("git.commit.placeholder")}
              rows={2}
              className="min-h-14 resize-none text-xs"
            />
            <div className="flex items-center justify-between gap-2">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!connected || !hasStaged || generatingMessage || busyAction !== null}
                onClick={() => void handleGenerateMessage()}
              >
                {generatingMessage ? <Spinner className="size-3" /> : <Sparkles className="size-3" />}
                <span>{generatingMessage ? t("git.commit.generating") : t("git.commit.generate")}</span>
              </Button>
              <Button
                type="button"
                variant="default"
                size="xs"
                disabled={!connected || !hasStaged || commitMessage.trim() === "" || busyAction !== null}
                onClick={() => void handleCommit()}
              >
                {busyAction === "commit" ? <Spinner className="size-3" /> : <Check className="size-3" />}
                <span>{busyAction === "commit" ? t("git.commit.submitting") : t("git.commit.submit")}</span>
              </Button>
            </div>
          </div>

          {/* File lists + Diff */}
          {status !== null && totalChanges === 0 ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Check />
                  </EmptyMedia>
                  <EmptyTitle>{t("git.empty.cleanTitle")}</EmptyTitle>
                  <EmptyDescription>{t("git.empty.cleanDesc")}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* Scrollable file groups (upper half) */}
              <div className="max-h-56 shrink-0 space-y-2.5 overflow-y-auto border-b border-border px-2.5 py-2">
                {status !== null && status.conflicted.length > 0 ? (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between px-1 text-xs font-medium text-destructive">
                      <span>{t("git.section.conflicted", { count: status.conflicted.length })}</span>
                    </div>
                    {status.conflicted.map((entry) => (
                      <GitFileRow
                        key={`conflict:${entry.path}`}
                        entry={entry}
                        staged={false}
                        selected={selectedFile !== null && !selectedFile.staged && selectedFile.path === entry.path}
                        busy={busyAction !== null}
                        connected={connected}
                        t={t}
                        onSelect={() => setSelectedFile({ path: entry.path, staged: false, untracked: false })}
                        onToggleStage={() =>
                          void runAction(`stage:${entry.path}`, () => actions.stage(projectId, { paths: [entry.path] }))
                        }
                        onOpenEditor={() => actions.openInEditor(projectId, entry.path)}
                      />
                    ))}
                  </div>
                ) : null}

                {/* Staged section */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between px-1">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t("git.section.staged", { count: status?.staged.length ?? 0 })}
                    </span>
                    {hasStaged ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={!connected || busyAction !== null}
                        onClick={() => void runAction("unstageAll", () => actions.unstage(projectId, { all: true }))}
                      >
                        {t("git.action.unstageAll")}
                      </Button>
                    ) : null}
                  </div>
                  {(status?.staged ?? []).map((entry) => (
                    <GitFileRow
                      key={`staged:${entry.path}`}
                      entry={entry}
                      staged
                      selected={selectedFile?.staged === true && selectedFile.path === entry.path}
                      busy={busyAction !== null}
                      connected={connected}
                      t={t}
                      onSelect={() => setSelectedFile({ path: entry.path, staged: true, untracked: false })}
                      onToggleStage={() =>
                        void runAction(`unstage:${entry.path}`, () =>
                          actions.unstage(projectId, { paths: [entry.path] }),
                        )
                      }
                      onOpenEditor={() => actions.openInEditor(projectId, entry.path)}
                    />
                  ))}
                </div>

                {/* Unstaged + untracked section */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between px-1">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t("git.section.unstaged", { count: unstagedEntries.length })}
                    </span>
                    {unstagedEntries.length > 0 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={!connected || busyAction !== null}
                        onClick={() => void runAction("stageAll", () => actions.stage(projectId, { all: true }))}
                      >
                        {t("git.action.stageAll")}
                      </Button>
                    ) : null}
                  </div>
                  {unstagedEntries.map((entry) => (
                    <GitFileRow
                      key={`unstaged:${entry.path}`}
                      entry={entry}
                      staged={false}
                      selected={selectedFile !== null && !selectedFile.staged && selectedFile.path === entry.path}
                      busy={busyAction !== null}
                      connected={connected}
                      t={t}
                      onSelect={() =>
                        setSelectedFile({
                          path: entry.path,
                          staged: false,
                          untracked: entry.status === "untracked",
                        })
                      }
                      onToggleStage={() =>
                        void runAction(`stage:${entry.path}`, () => actions.stage(projectId, { paths: [entry.path] }))
                      }
                      onDiscard={() => setDiscardTarget(entry.path)}
                      onOpenEditor={() => actions.openInEditor(projectId, entry.path)}
                    />
                  ))}
                </div>
              </div>

              {/* Diff preview area (lower half) */}
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-2.5">
                {selectedFile === null ? (
                  <Empty className="flex-1 border-0">
                    <EmptyHeader>
                      <EmptyDescription className="text-xs">{t("git.empty.selectFile")}</EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                ) : (
                  <>
                    <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <Badge variant="outline" className="shrink-0">
                          {selectedFile.staged ? t("git.diff.stagedTag") : t("git.diff.unstagedTag")}
                        </Badge>
                        <span className="truncate font-mono text-xs font-medium">{selectedFile.path}</span>
                      </div>
                      <ToggleGroup
                        variant="outline"
                        size="sm"
                        spacing={0}
                        value={[diffMode]}
                        onValueChange={(values) => {
                          const next = values[0];
                          if (next === "unified" || next === "split") setDiffMode(next);
                        }}
                      >
                        <ToggleGroupItem value="unified" className="h-6 gap-1 px-1.5! text-xs">
                          <Rows2 className="size-3" />
                          <span>{t("git.diff.unified")}</span>
                        </ToggleGroupItem>
                        <ToggleGroupItem value="split" className="h-6 gap-1 px-1.5! text-xs">
                          <Columns2 className="size-3" />
                          <span>{t("git.diff.split")}</span>
                        </ToggleGroupItem>
                      </ToggleGroup>
                    </div>

                    {loadingDiff ? (
                      <div className="flex flex-1 items-center justify-center">
                        <Spinner className="size-4" />
                      </div>
                    ) : diffResult?.binary === true ? (
                      <Empty className="flex-1 border-0">
                        <EmptyHeader>
                          <EmptyDescription className="text-xs">{t("git.empty.binaryDiff")}</EmptyDescription>
                        </EmptyHeader>
                      </Empty>
                    ) : diffResult === null || diffResult.hunks.length === 0 ? (
                      <Empty className="flex-1 border-0">
                        <EmptyHeader>
                          <EmptyDescription className="text-xs">{t("git.empty.emptyDiff")}</EmptyDescription>
                        </EmptyHeader>
                      </Empty>
                    ) : (
                      <DiffView
                        className="min-h-0 flex-1"
                        hunks={diffResult.hunks}
                        viewMode={diffMode}
                        filePath={selectedFile.path}
                        renderHunkHeaderActions={(hunkIndex) => (
                          <>
                            {!selectedFile.staged && !selectedFile.untracked ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="text-muted-foreground hover:text-destructive"
                                disabled={!connected || busyAction !== null}
                                onClick={() => {
                                  const hunkHash = diffResult.hunks[hunkIndex]?.hash ?? "";
                                  setDiscardHunkTarget({ path: selectedFile.path, hunkIndex, hunkHash });
                                }}
                              >
                                {t("git.action.discardHunk")}
                              </Button>
                            ) : null}
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              disabled={!connected || busyAction !== null}
                              onClick={() => {
                                const hunkHash = diffResult.hunks[hunkIndex]?.hash ?? "";
                                if (selectedFile.staged) {
                                  void runAction(`unstageHunk:${hunkIndex}`, () =>
                                    actions.unstageHunk(projectId, selectedFile.path, hunkIndex, hunkHash),
                                  );
                                } else if (selectedFile.untracked) {
                                  void runAction(`stage:${selectedFile.path}`, () =>
                                    actions.stage(projectId, { paths: [selectedFile.path] }),
                                  );
                                } else {
                                  void runAction(`stageHunk:${hunkIndex}`, () =>
                                    actions.stageHunk(projectId, selectedFile.path, hunkIndex, hunkHash),
                                  );
                                }
                              }}
                            >
                              {selectedFile.staged
                                ? t("git.action.unstageHunk")
                                : selectedFile.untracked
                                  ? t("git.action.stageFile")
                                  : t("git.action.stageHunk")}
                            </Button>
                          </>
                        )}
                      />
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      ) : null}

      {/* Sub-view 2: Branches */}
      {subView === "branches" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
          <div className="flex items-center gap-2">
            <Input
              value={newBranchName}
              onChange={(event) => setNewBranchName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && newBranchName.trim() !== "") {
                  event.preventDefault();
                  void handleCreateBranch();
                }
              }}
              placeholder={t("git.branch.createPlaceholder")}
              className="h-8 text-xs"
            />
            <Button
              type="button"
              size="sm"
              disabled={!connected || newBranchName.trim() === "" || busyAction !== null}
              onClick={() => void handleCreateBranch()}
            >
              <Plus className="size-3.5" />
              <span>{t("git.branch.create")}</span>
            </Button>
          </div>

          {sortedBranches.length === 0 ? (
            <Empty className="border-0 py-6">
              <EmptyHeader>
                <EmptyDescription className="text-xs">{t("git.branch.empty")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="space-y-1">
              {sortedBranches.map((branch) => (
                <div
                  key={branch.name}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/70 px-2.5 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate font-mono font-medium">{branch.name}</span>
                      {branch.current ? <Badge variant="secondary">{t("git.branch.current")}</Badge> : null}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 font-mono text-xs text-muted-foreground">
                      <span>{branch.sha}</span>
                      {branch.upstream !== undefined ? <span className="truncate">{branch.upstream}</span> : null}
                      {branch.ahead > 0 ? <span>↑{branch.ahead}</span> : null}
                      {branch.behind > 0 ? <span>↓{branch.behind}</span> : null}
                    </div>
                  </div>
                  {!branch.current ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={!connected || busyAction !== null}
                      onClick={() =>
                        void runAction(
                          `checkout:${branch.name}`,
                          () => actions.checkout(projectId, branch.name),
                          t("git.toast.checkedOut", { branch: branch.name }),
                        )
                      }
                    >
                      {t("git.branch.switch")}
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {/* Sub-view 3: Worktrees */}
      {subView === "worktrees" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
          <div className="flex items-center justify-end">
            <Button type="button" size="xs" disabled={!connected} onClick={() => setCreateWtOpen(true)}>
              <Plus className="size-3.5" />
              <span>{t("git.worktree.create")}</span>
            </Button>
          </div>

          {worktreesList.length === 0 ? (
            <Empty className="border-0 py-6">
              <EmptyHeader>
                <EmptyDescription className="text-xs">{t("git.worktree.empty")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="space-y-1.5">
              {worktreesList.map((wt) => (
                <div
                  key={wt.path}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/70 px-2.5 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate font-mono font-medium">
                        {wt.branch ?? (wt.detached ? t("git.worktree.detachedBadge") : wt.head.slice(0, 7))}
                      </span>
                      {wt.main ? <Badge variant="secondary">{t("git.worktree.mainBadge")}</Badge> : null}
                      {wt.locked ? <Badge variant="outline">{t("git.worktree.lockedBadge")}</Badge> : null}
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">{wt.path}</p>
                  </div>
                  {!wt.main ? (
                    <Button
                      type="button"
                      variant="destructive"
                      size="xs"
                      disabled={!connected || busyAction !== null}
                      onClick={() => setRemoveWorktreeTarget(wt.path)}
                    >
                      <Trash2 className="size-3" />
                      <span>{t("git.worktree.remove")}</span>
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {/* Discard confirmation dialog */}
      <AlertDialog open={discardTarget !== null} onOpenChange={(open) => !open && setDiscardTarget(null)}>
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("git.discard.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("git.discard.description", { path: discardTarget ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("git.discard.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                const target = discardTarget;
                setDiscardTarget(null);
                if (target === null) return;
                void runAction(
                  `discard:${target}`,
                  () => actions.discard(projectId, [target]),
                  t("git.toast.discarded", { path: target }),
                );
              }}
            >
              {t("git.discard.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Discard hunk confirmation dialog */}
      <AlertDialog open={discardHunkTarget !== null} onOpenChange={(open) => !open && setDiscardHunkTarget(null)}>
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("git.discardHunk.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("git.discardHunk.description", { path: discardHunkTarget?.path ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("git.discard.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                const target = discardHunkTarget;
                setDiscardHunkTarget(null);
                if (target === null) return;
                void runAction(
                  `discardHunk:${target.hunkIndex}`,
                  () => actions.discardHunk(projectId, target.path, target.hunkIndex, target.hunkHash),
                  t("git.toast.hunkDiscarded"),
                );
              }}
            >
              {t("git.action.discardHunk")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Remove worktree confirmation dialog */}
      <AlertDialog
        open={removeWorktreeTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRemoveWorktreeTarget(null);
            setForceRemoveWorktree(false);
          }
        }}
      >
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("git.worktree.removeTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("git.worktree.removeDesc", { path: removeWorktreeTarget ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex items-center justify-between gap-2 py-1">
            <Label htmlFor="sokami-wt-force-remove" className="cursor-pointer text-xs text-muted-foreground">
              {t("git.worktree.removeForce")}
            </Label>
            <Switch
              id="sokami-wt-force-remove"
              checked={forceRemoveWorktree}
              onCheckedChange={setForceRemoveWorktree}
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("git.worktree.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                const target = removeWorktreeTarget;
                const force = forceRemoveWorktree;
                setRemoveWorktreeTarget(null);
                setForceRemoveWorktree(false);
                if (target === null) return;
                void runAction(
                  `removeWt:${target}`,
                  () => actions.removeWorktree(projectId, target, force),
                  t("git.toast.worktreeRemoved"),
                );
              }}
            >
              {t("git.worktree.removeConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Create worktree dialog */}
      <Dialog open={createWtOpen} onOpenChange={setCreateWtOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("git.worktree.createTitle")}</DialogTitle>
            <DialogDescription>{t("git.worktree.createDesc")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-1">
            <div className="space-y-1.5">
              <Label htmlFor="sokami-wt-path">{t("git.worktree.pathLabel")}</Label>
              <Input
                id="sokami-wt-path"
                value={wtPath}
                onChange={(event) => setWtPath(event.target.value)}
                placeholder={t("git.worktree.pathPlaceholder")}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sokami-wt-branch">{t("git.worktree.branchLabel")}</Label>
              <Input
                id="sokami-wt-branch"
                value={wtBranch}
                onChange={(event) => setWtBranch(event.target.value)}
                placeholder={t("git.worktree.branchPlaceholder")}
              />
            </div>
            <div className="flex items-center justify-between gap-2 pt-1">
              <Label htmlFor="sokami-wt-create-branch" className="font-normal">
                {t("git.worktree.createBranch")}
              </Label>
              <Switch
                id="sokami-wt-create-branch"
                checked={wtCreateBranch}
                onCheckedChange={(checked) => setWtCreateBranch(checked === true)}
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="sokami-wt-register" className="font-normal">
                {t("git.worktree.registerProject")}
              </Label>
              <Switch
                id="sokami-wt-register"
                checked={wtRegisterProject}
                onCheckedChange={(checked) => setWtRegisterProject(checked === true)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setCreateWtOpen(false)}>
              {t("git.worktree.cancel")}
            </Button>
            <Button
              type="button"
              disabled={!connected || wtPath.trim() === "" || wtBranch.trim() === "" || busyAction !== null}
              onClick={() => void handleCreateWorktree()}
            >
              {t("git.worktree.confirmCreate")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
