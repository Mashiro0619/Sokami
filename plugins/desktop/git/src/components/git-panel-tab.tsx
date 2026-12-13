// Git workbench tab: changes staging (per-file & per-hunk), AI commit message, branches, remotes, and worktrees.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type {
  GeneratedCommitMessage,
  GitBranchesResult,
  GitDiffResult,
  GitFileEntry,
  GitStatusResult,
  GitWorktreeInfo,
} from "@sokami/host-git/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { ButtonGroup } from "@sokami/ui-desktop/components/button-group";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@sokami/ui-desktop/components/combobox";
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
import { Item, ItemActions, ItemContent } from "@sokami/ui-desktop/components/item";
import { Label } from "@sokami/ui-desktop/components/label";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@sokami/ui-desktop/components/resizable";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Tabs, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { DiffView, type DiffViewMode } from "@sokami/ui-desktop/composed/diff-view";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { useVirtualRows } from "@sokami/ui-desktop/hooks/use-virtual-rows";
import { primaryEnter, shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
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
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CommitDraft } from "../commit-drafts.ts";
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
import { affectsSelection, coalesceRefresh, type GitRefresh, workspaceKey } from "../refresh.ts";

type GitSubView = "changes" | "branches" | "worktrees";

export interface GitPanelActions {
  status(projectId: ProjectId): Promise<GitStatusResult>;
  diff(projectId: ProjectId, path: string, staged: boolean, signal: AbortSignal): Promise<GitDiffResult>;
  readFileLines?(projectId: ProjectId, relPath: string): Promise<readonly string[] | null>;
  stage(projectId: ProjectId, options: { paths?: string[]; all?: boolean }): Promise<void>;
  unstage(projectId: ProjectId, options: { paths?: string[]; all?: boolean }): Promise<void>;
  stageHunk(projectId: ProjectId, path: string, hunkIndex: number, hunkHash: string): Promise<void>;
  unstageHunk(projectId: ProjectId, path: string, hunkIndex: number, hunkHash: string): Promise<void>;
  discardHunk(projectId: ProjectId, path: string, hunkIndex: number, hunkHash: string): Promise<void>;
  discard(projectId: ProjectId, paths: string[]): Promise<void>;
  generateCommitMessage(projectId: ProjectId, root: string): Promise<GeneratedCommitMessage>;
  commit(
    projectId: ProjectId,
    root: string,
    message: string,
    expectedSnapshot?: string,
  ): Promise<{ sha: string; summary: string }>;
  branches(projectId: ProjectId): Promise<GitBranchesResult>;
  checkout(projectId: ProjectId, branch: string): Promise<void>;
  createBranch(projectId: ProjectId, name: string, checkout?: boolean): Promise<void>;
  fetch(projectId: ProjectId): Promise<string>;
  pull(projectId: ProjectId): Promise<string>;
  push(projectId: ProjectId, setUpstream?: boolean): Promise<string>;
  worktrees(projectId: ProjectId, includeUsage: boolean): Promise<readonly GitWorktreeInfo[]>;
  createWorktree(
    projectId: ProjectId,
    input: { path: string; branch: string; createBranch?: boolean; registerAsProject?: boolean },
  ): Promise<{ path: string; projectId?: ProjectId }>;
  removeWorktree(projectId: ProjectId, path: string, force?: boolean): Promise<void>;
  openInEditor(projectId: ProjectId, relPath: string): void;
  openExternal(path: string): void;
}

export interface GitPanelTabDeps {
  readonly connectionSource: Source<ConnectionState>;
  readonly refreshVersionsSource: Source<Readonly<Record<string, GitRefresh>>>;
  draftFor(projectPath: string | null, workspacePath: string | null): CommitDraft;
  readonly t: Translate;
  actionsFor(worktree: string | null, sessionId: SessionId | null): GitPanelActions;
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
  const secondaryAction = cn(
    "text-muted-foreground transition-opacity duration-100 hover:text-foreground",
    !selected &&
      "pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
  );
  const letter = statusLetter(entry.status);
  const label = statusLabel(t, entry.status);
  const slash = Math.max(entry.path.lastIndexOf("/"), entry.path.lastIndexOf("\\"));
  const dirPart = slash >= 0 ? entry.path.slice(0, slash + 1) : "";
  const namePart = slash >= 0 ? entry.path.slice(slash + 1) : entry.path;
  return (
    <Item
      size="xs"
      data-git-file={entry.path}
      data-git-staged={staged ? "true" : "false"}
      className={cn(
        "group/row flex-nowrap items-center gap-1 rounded-xl border-0 px-1.5 py-0.5 text-xs transition-colors",
        selected ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
      )}
    >
      <ItemContent className="min-w-0">
        <Button
          type="button"
          variant="plain"
          size="xs"
          data-git-select=""
          aria-current={selected ? "true" : undefined}
          onClick={onSelect}
          className="h-6 w-full justify-start gap-1.5 rounded-lg px-0.5 text-left text-xs font-normal focus-visible:underline"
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
          <span title={entry.path} className="flex min-w-0 flex-1 items-baseline overflow-hidden font-mono text-xs">
            {dirPart !== "" ? <span className="min-w-0 truncate text-muted-foreground">{dirPart}</span> : null}
            <span className="max-w-full shrink-0 truncate">{namePart}</span>
          </span>
        </Button>
      </ItemContent>

      <ItemActions className="shrink-0 gap-0.5">
        {entry.status !== "deleted" ? (
          <IconActionButton
            tooltip={t("git.action.openFile")}
            size="icon-xs"
            className={secondaryAction}
            onClick={onOpenEditor}
          >
            <ExternalLink className="size-3" />
          </IconActionButton>
        ) : null}
        {!staged && onDiscard !== undefined ? (
          <IconActionButton
            tooltip={t("git.action.discardFile")}
            size="icon-xs"
            className={cn(secondaryAction, "hover:text-destructive")}
            disabled={!connected || busy}
            onClick={onDiscard}
          >
            <Undo2 className="size-3" />
          </IconActionButton>
        ) : null}
        <IconActionButton
          tooltip={staged ? t("git.action.unstageFile") : t("git.action.stageFile")}
          size="icon-xs"
          disabled={!connected || busy}
          onClick={onToggleStage}
        >
          {staged ? <Minus className="size-3" /> : <Plus className="size-3" />}
        </IconActionButton>
      </ItemActions>
    </Item>
  );
}

interface FileGroup {
  keyPrefix: string;
  label: string;
  headerClass: string;
  entries: readonly GitFileEntry[];
  staged: boolean;
  allowDiscard: boolean;
  bulkAction?: { label: string; onClick: () => void };
}

// Each group contributes one heading. There are at most three groups, so indexing never walks the file list.
function gitRow(groups: readonly FileGroup[], index: number) {
  for (const group of groups) {
    if (index === 0) return { group, entry: undefined, key: `header:${group.keyPrefix}` };
    const entry = group.entries[index - 1];
    if (entry) return { group, entry, key: `${group.keyPrefix}:${entry.path}` };
    index -= group.entries.length + 1;
  }
  return null;
}

function GitChangedFiles({
  groups,
  children,
}: {
  groups: readonly FileGroup[];
  children: (group: FileGroup, entry: GitFileEntry | undefined) => ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(-1);
  const count = groups.reduce((sum, g) => sum + 1 + g.entries.length, 0);
  const rows = useVirtualRows({
    count,
    rowHeight: 28,
    gap: 4,
    paddingStart: 8,
    paddingEnd: 8,
    pinnedIndex: focused,
    getKey: useCallback((i: number) => gitRow(groups, i)?.key ?? String(i), [groups]),
    getScrollElement: () => content.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null,
  });
  const navigate = (e: KeyboardEvent<HTMLDivElement>) => {
    if (
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      !(e.target instanceof HTMLElement) ||
      !e.target.closest("[data-git-select]")
    )
      return;
    const current = Number(e.target.closest<HTMLElement>("[data-index]")?.dataset.index);
    const direction = e.key === "Home" || e.key === "ArrowDown" ? 1 : -1;
    let index: number;
    if (e.key === "Home") index = 0;
    else if (e.key === "End") index = count - 1;
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") index = current + direction;
    else return;
    e.preventDefault();
    while (index >= 0 && index < count && !gitRow(groups, index)?.entry) index += direction;
    if (index < 0 || index >= count) return;
    rows.scrollToIndex(index, { align: "auto" });
    requestAnimationFrame(() =>
      content.current
        ?.querySelector<HTMLElement>(`[data-index="${index}"] [data-git-select]`)
        ?.focus({ preventScroll: true }),
    );
  };
  return (
    <ScrollArea className="size-full">
      <div
        ref={content}
        className="relative [overflow-anchor:none]"
        style={{ height: rows.getTotalSize() }}
        onKeyDownCapture={navigate}
        onBlurCapture={() => setFocused(-1)}
      >
        {rows.getVirtualItems().map((item) => {
          const row = gitRow(groups, item.index);
          if (!row) return null;
          return (
            <div
              key={item.key}
              data-index={item.index}
              ref={rows.measureElement}
              className="absolute inset-x-2.5"
              style={{ top: item.start }}
              onFocusCapture={() => setFocused(item.index)}
            >
              {children(row.group, row.entry)}
            </div>
          );
        })}
      </div>
    </ScrollArea>
  );
}

function WorktreeUsage({ usage, t }: { usage: GitWorktreeInfo["usage"]; t: Translate }) {
  if (!usage) return <p className="text-muted-foreground">{t("git.usage.unknown")}</p>;
  if (!usage.length) return <p className="text-muted-foreground">{t("git.usage.none")}</p>;
  return (
    <Collapsible>
      <CollapsibleTrigger className="min-h-6 cursor-pointer text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring">
        {t("git.usage.show", { count: usage.length })}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="max-h-56 divide-y overflow-y-auto">
          {usage.map((item) => (
            <li
              className="py-1 wrap-anywhere"
              key={JSON.stringify([item.kind, item.id, "path" in item ? item.path : null])}
            >
              <span className="font-medium">{t(`git.usage.${item.kind}`)}</span>
              {"title" in item ? ` · ${item.title}` : null}
              {item.kind === "session" && item.running ? ` · ${t("git.usage.running")}` : null}
              {item.kind === "session" && item.inherited ? ` · ${t("git.usage.inherited")}` : null}
              {"path" in item ? <div className="font-mono">{item.path}</div> : null}
              <div className="select-text font-mono text-muted-foreground">
                {item.id}
                {item.kind === "job" ? ` · ${item.sessionId}` : null}
                {item.kind === "session" && item.parent ? ` · ${t("git.usage.parent", { id: item.parent })}` : null}
              </div>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function GitPanelTab({ scope, active, updateTab, useSource, deps }: GitPanelTabProps) {
  const { connectionSource, refreshVersionsSource, t, actionsFor } = deps;
  const worktree = scope.workspacePath === scope.projectPath ? null : scope.workspacePath;
  const actions = useMemo(() => actionsFor(worktree, scope.sessionId), [actionsFor, worktree, scope.sessionId]);
  const connection = useSource(connectionSource);
  const connected = connection.state === "connected";
  const refreshVersions = useSource(refreshVersionsSource);
  const projectId = scope.projectId;
  const scopeKey = workspaceKey(
    projectId ?? "",
    scope.workspacePath === scope.projectPath ? null : scope.workspacePath,
  );
  const refresh = refreshVersions[scopeKey];
  const focusVersion = refreshVersions["*"]?.revision ?? 0;
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const [branchVersion, setBranchVersion] = useState(0);
  const [worktreeVersion, setWorktreeVersion] = useState(0);
  const [manualDiffVersion, setManualDiffVersion] = useState(0);

  const [subView, setSubView] = useState<GitSubView>("changes");
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [branchesData, setBranchesData] = useState<GitBranchesResult | null>(null);
  const [worktreesList, setWorktreesList] = useState<readonly GitWorktreeInfo[]>([]);
  const [usageStatus, setUsageStatus] = useState<"loading" | "ready" | "unknown">("loading");
  const [selectedFile, setSelectedFile] = useState<SelectedGitFile | null>(null);
  const [diffResult, setDiffResult] = useState<GitDiffResult | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffMode, setDiffMode] = useState<DiffViewMode>("unified");
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const loadingDiffSlow = useLasting(loadingDiff);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const loadingStatusSlow = useLasting(loadingStatus);
  const commitSlow = useLasting(busyAction === "commit");

  const draft = deps.draftFor(scope.projectPath, scope.workspacePath);
  const { message: commitMessage, generated, suggestion } = useSource(draft.source);
  const coverage = suggestion ?? generated;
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
  const refreshDiff = useRef<(() => void) | null>(null);
  const genSeqRef = useRef(0);
  const previousDiff = useRef<number | null>(null);

  const requestStatus = useCallback(async () => {
    if (projectId === null || !connected || scopeKey !== scopeRef.current) return;
    const seq = ++statusSeqRef.current;
    setLoadingStatus(true);
    try {
      const nextStatus = await actions.status(projectId);
      if (seq !== statusSeqRef.current) return;
      setStatus(nextStatus);
      setSelectedFile((prev) => resolveSelectedGitFile(prev, nextStatus));

      const nextBadge = countGitChanges(nextStatus);
      const badgeValue = nextBadge > 0 ? nextBadge : undefined;
      if (lastBadgeRef.current !== badgeValue) {
        lastBadgeRef.current = badgeValue;
        updateTabRef.current({ ...(badgeValue !== undefined ? { badge: badgeValue } : { badge: 0 }) });
      }

      if (!nextStatus.isRepo) {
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
  }, [actions, connected, projectId, scopeKey, t]);
  const loadStatus = useMemo(() => coalesceRefresh(requestStatus), [requestStatus]);
  const refreshAfterAction = async (key: string) => {
    if (scopeKey !== scopeRef.current) return;
    if (!/^(?:(?:un)?stage|discard)/.test(key)) {
      setBranchVersion((v) => v + 1);
      if (key !== "fetch" && key !== "push") setWorktreeVersion((v) => v + 1);
    }
    setManualDiffVersion((v) => v + 1);
    await loadStatus();
  };

  // Reset transient controls on project/worktree switches. Drafts are independently owned.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional full state reset on project switch or relocation.
  useEffect(() => {
    statusSeqRef.current += 1;
    genSeqRef.current += 1;
    loadedProjectRef.current = null;
    previousDiff.current = null;
    setStatus(null);
    setBranchesData(null);
    setWorktreesList([]);
    setSelectedFile(null);
    setDiffResult(null);
    setGeneratingMessage(false);
    setNewBranchName("");
    setDiscardTarget(null);
    setDiscardHunkTarget(null);
    setRemoveWorktreeTarget(null);
    setForceRemoveWorktree(false);
    setCreateWtOpen(false);
    setLoadingStatus(false);
    setLoadingDiff(false);
    if (lastBadgeRef.current !== undefined) {
      lastBadgeRef.current = undefined;
      updateTabRef.current({ badge: 0 });
    }
  }, [projectId, scope.workspacePath]);

  // A file event invalidates status. Branches and worktrees use independent signals.
  useEffect(() => {
    if (projectId === null || !connected) return;
    void refresh;
    void focusVersion;
    if (active || loadedProjectRef.current !== projectId) {
      loadedProjectRef.current = projectId;
      void loadStatus();
    }
  }, [active, connected, loadStatus, projectId, refresh, focusVersion]);

  const repoRoot = status?.repoRoot;
  const branchSignal = (refresh?.branches ?? 0) + branchVersion + focusVersion;
  const worktreeSignal = (refresh?.worktrees ?? 0) + worktreeVersion + focusVersion;
  useEffect(() => {
    if (!connected || !active || !repoRoot || !projectId) return;
    void branchSignal;
    let current = true;
    void actions
      .branches(projectId)
      .then((data) => {
        if (current) setBranchesData(data);
      })
      .catch((error) => {
        if (current) toast.error(formatGitError(t, error));
      });
    return () => {
      current = false;
    };
  }, [branchSignal, active, connected, projectId, repoRoot, actions, t]);
  const includeUsage = subView === "worktrees";
  useEffect(() => {
    if (!connected || !active || !repoRoot || !projectId) return;
    void worktreeSignal;
    let current = true;
    if (includeUsage) setUsageStatus("loading");
    void actions
      .worktrees(projectId, includeUsage)
      .then((data) => {
        if (!current) return;
        setWorktreesList(data);
        setUsageStatus(includeUsage ? "ready" : "unknown");
      })
      .catch((error) => {
        if (!current) return;
        setUsageStatus("unknown");
        toast.error(formatGitError(t, error));
      });
    return () => {
      current = false;
    };
  }, [worktreeSignal, active, connected, projectId, repoRoot, actions, t, includeUsage]);

  // A switch invalidates pending reads, while updates to one target share a single trailing read.
  const diffTarget = useMemo(
    () =>
      active && subView === "changes" && projectId && connected && selectedFile && repoRoot
        ? { actions, projectId, selectedFile, repoRoot, t }
        : null,
    [active, subView, projectId, connected, selectedFile, repoRoot, actions, t],
  );
  useLayoutEffect(() => {
    previousDiff.current = null;
    setDiffResult(null);
    setDiffError(null);
    setLoadingDiff(false);
    if (!diffTarget) return;
    const { projectId, selectedFile, actions, t } = diffTarget;
    const controller = new AbortController();
    const { signal } = controller;
    let revision = 0;
    const run = coalesceRefresh(async () => {
      if (signal.aborted) return;
      const started = revision;
      try {
        const result = await actions.diff(projectId, selectedFile.path, selectedFile.staged, signal);
        if (!signal.aborted && started === revision) setDiffResult(result);
      } catch (error) {
        if (!signal.aborted && started === revision) {
          setDiffResult(null);
          setDiffError(formatGitError(t, error));
        }
      } finally {
        if (!signal.aborted && started === revision) setLoadingDiff(false);
      }
    });
    refreshDiff.current = () => {
      revision++;
      setLoadingDiff(true);
      setDiffError(null);
      void run();
    };
    return () => {
      refreshDiff.current = null;
      controller.abort();
    };
  }, [diffTarget]);

  useEffect(() => {
    if (!diffTarget || !refreshDiff.current) return;
    const key = manualDiffVersion + focusVersion;
    if (previousDiff.current === key && refresh && !affectsSelection(refresh.paths, diffTarget.selectedFile.path))
      return;
    previousDiff.current = key;
    refreshDiff.current();
  }, [diffTarget, manualDiffVersion, focusVersion, refresh]);

  const totalChanges = useMemo(() => countGitChanges(status), [status]);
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
      await refreshAfterAction(key);
    } catch (error) {
      toast.error(formatGitError(t, error));
      const data =
        typeof error === "object" && error !== null && "data" in error
          ? (error.data as { code?: unknown } | undefined)
          : undefined;
      if (data?.code === "git.stale_hunk") {
        await refreshAfterAction(key);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleGenerateMessage = async (): Promise<void> => {
    if (projectId === null || !connected || generatingMessage || !status?.repoRoot) return;
    const seq = ++genSeqRef.current;
    const { revision } = draft.source.getSnapshot();
    setGeneratingMessage(true);
    try {
      const result = await actions.generateCommitMessage(projectId, status.repoRoot);
      if (seq !== genSeqRef.current) return;
      if (draft.receive(revision, result)) toast(t("git.toast.generated"));
    } catch (error) {
      if (seq === genSeqRef.current) toast.error(formatGitError(t, error));
    } finally {
      if (seq === genSeqRef.current) setGeneratingMessage(false);
    }
  };

  const handleCommit = async (): Promise<void> => {
    const root = status?.repoRoot;
    if (projectId === null || !connected || commitMessage.trim() === "" || !root) return;
    await runAction("commit", async () => {
      const submitted = draft.source.getSnapshot();
      genSeqRef.current++;
      setGeneratingMessage(false);
      const result = await actions.commit(projectId, root, submitted.message.trim(), submitted.generated?.snapshot);
      draft.committed(submitted.revision);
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
            <Combobox
              items={sortedBranches.map((b) => b.name)}
              value={status.branch}
              disabled={!connected || busyAction !== null}
              onValueChange={(branch) => {
                if (typeof branch !== "string" || branch === "" || branch === status.branch) return;
                void runAction(
                  "checkout",
                  () => actions.checkout(projectId, branch),
                  t("git.toast.checkedOut", { branch }),
                );
              }}
            >
              <ComboboxTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!connected || busyAction !== null}
                    aria-label={t("git.branch.switch")}
                    className="max-w-44 gap-1 px-2 text-xs font-medium"
                  />
                }
              >
                <span className="min-w-0 truncate font-mono">{currentBranchLabel}</span>
              </ComboboxTrigger>
              <ComboboxContent align="start" className="w-60">
                <ComboboxInput
                  showSearch
                  showTrigger={false}
                  placeholder={t("git.branch.searchPlaceholder")}
                  aria-label={t("git.branch.searchPlaceholder")}
                />
                <ComboboxEmpty>{t("git.branch.noMatch")}</ComboboxEmpty>
                <ComboboxList>
                  {(branchName: string) => (
                    <ComboboxItem key={branchName} value={branchName} className="font-mono text-xs">
                      <span className="min-w-0 truncate">{branchName}</span>
                    </ComboboxItem>
                  )}
                </ComboboxList>
              </ComboboxContent>
            </Combobox>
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
          <ButtonGroup>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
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
                    variant="outline"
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
                    variant="outline"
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
          </ButtonGroup>
          <IconActionButton
            tooltip={t("git.remote.refresh")}
            size="icon-xs"
            disabled={!connected || loadingStatus}
            onClick={() => void refreshAfterAction("refresh")}
          >
            <RefreshCw className={cn("size-3.5", loadingStatusSlow && "animate-spin")} />
          </IconActionButton>
        </div>
      </div>

      {/* Sub-view navigation tabs */}
      <div className="flex shrink-0 items-center overflow-x-auto scroll-fade-x no-scrollbar border-b border-border bg-muted/20 px-3 py-1.5">
        <Tabs
          value={subView}
          onValueChange={(next) => {
            if (next === "changes" || next === "branches" || next === "worktrees") setSubView(next);
          }}
          className="gap-0"
        >
          <TabsList>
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
          {/* Commit composer — hidden when working tree is clean */}
          {status === null || totalChanges > 0 || commitMessage !== "" || suggestion ? (
            <div className="shrink-0 space-y-2 border-b border-border px-3 py-2.5">
              <Textarea
                aria-label={shortcutLabel(t("git.commit.placeholder"))}
                value={commitMessage}
                onChange={(event) => draft.edit(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (primaryEnter(event) && hasStaged && commitMessage.trim() !== "") {
                    event.preventDefault();
                    void handleCommit();
                  }
                }}
                placeholder={shortcutLabel(t("git.commit.placeholder"))}
                rows={2}
                className="min-h-14 resize-none text-xs"
              />
              {suggestion ? (
                <div className="space-y-1 border-l-2 border-primary pl-2">
                  <p className="text-xs text-muted-foreground">{t("git.commit.suggestion")}</p>
                  <p className="max-h-24 overflow-auto whitespace-pre-wrap break-words text-xs">{suggestion.message}</p>
                  <div className="flex flex-wrap gap-1">
                    <Button size="xs" variant="outline" onClick={() => draft.resolveSuggestion(true)}>
                      {t("git.commit.accept")}
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => draft.resolveSuggestion(false)}>
                      {t("git.commit.keep")}
                    </Button>
                  </div>
                </div>
              ) : null}
              {coverage ? (
                <p className="text-xs text-muted-foreground">
                  {t("git.commit.coverage", {
                    files: coverage.files,
                    listed: coverage.listedFiles,
                    excerpted: coverage.excerptedFiles,
                  })}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-2">
                <Button
                  type="button"
                  variant="secondary"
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
                  {commitSlow ? <Spinner className="size-3" /> : <Check className="size-3" />}
                  <span>{busyAction === "commit" ? t("git.commit.submitting") : t("git.commit.submit")}</span>
                </Button>
              </div>
            </div>
          ) : null}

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
            <ResizablePanelGroup orientation="vertical" className="min-h-0 flex-1 overflow-hidden">
              {/* Scrollable file groups (upper half) */}
              <ResizablePanel id="git-files" defaultSize="38%" minSize={96} className="min-h-0 overflow-hidden">
                <GitChangedFiles
                  groups={[
                    ...(status !== null && status.conflicted.length > 0
                      ? [
                          {
                            keyPrefix: "conflict",
                            label: t("git.section.conflicted", { count: status.conflicted.length }),
                            headerClass: "text-destructive",
                            entries: status.conflicted,
                            staged: false,
                            allowDiscard: false,
                          },
                        ]
                      : []),
                    {
                      keyPrefix: "staged",
                      label: t("git.section.staged", { count: status?.staged.length ?? 0 }),
                      headerClass: "text-muted-foreground",
                      entries: status?.staged ?? [],
                      staged: true,
                      allowDiscard: false,
                      ...(hasStaged
                        ? {
                            bulkAction: {
                              label: t("git.action.unstageAll"),
                              onClick: () =>
                                void runAction("unstageAll", () => actions.unstage(projectId, { all: true })),
                            },
                          }
                        : {}),
                    },
                    {
                      keyPrefix: "unstaged",
                      label: t("git.section.unstaged", { count: unstagedEntries.length }),
                      headerClass: "text-muted-foreground",
                      entries: unstagedEntries,
                      staged: false,
                      allowDiscard: true,
                      ...(unstagedEntries.length > 0
                        ? {
                            bulkAction: {
                              label: t("git.action.stageAll"),
                              onClick: () => void runAction("stageAll", () => actions.stage(projectId, { all: true })),
                            },
                          }
                        : {}),
                    },
                  ]}
                >
                  {(group, entry) =>
                    entry ? (
                      <GitFileRow
                        key={`${group.keyPrefix}:${entry.path}`}
                        entry={entry}
                        staged={group.staged}
                        selected={
                          selectedFile !== null &&
                          selectedFile.staged === group.staged &&
                          selectedFile.path === entry.path
                        }
                        busy={busyAction !== null}
                        connected={connected}
                        t={t}
                        onSelect={() =>
                          setSelectedFile({
                            path: entry.path,
                            staged: group.staged,
                            untracked: group.allowDiscard && entry.status === "untracked",
                          })
                        }
                        onToggleStage={() =>
                          void runAction(`${group.staged ? "unstage" : "stage"}:${entry.path}`, () =>
                            group.staged
                              ? actions.unstage(projectId, { paths: [entry.path] })
                              : actions.stage(projectId, { paths: [entry.path] }),
                          )
                        }
                        {...(group.allowDiscard ? { onDiscard: () => setDiscardTarget(entry.path) } : {})}
                        onOpenEditor={() => actions.openInEditor(projectId, entry.path)}
                      />
                    ) : (
                      <div className="flex items-center justify-between px-1">
                        <span className={`text-xs font-medium ${group.headerClass}`}>{group.label}</span>
                        {"bulkAction" in group && group.bulkAction !== undefined ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={!connected || busyAction !== null}
                            onClick={group.bulkAction.onClick}
                          >
                            {group.bulkAction.label}
                          </Button>
                        ) : null}
                      </div>
                    )
                  }
                </GitChangedFiles>
              </ResizablePanel>

              <ResizableHandle aria-label={t("git.layout.resizeDiff")} />

              {/* Diff preview area (lower half) */}
              <ResizablePanel id="git-diff" minSize={120} className="min-h-0 overflow-hidden">
                <div className="flex size-full min-h-0 flex-col overflow-hidden p-2.5">
                  {selectedFile === null ? (
                    <Empty className="flex-1 border-0">
                      <EmptyHeader>
                        <EmptyDescription className="text-xs">{t("git.empty.selectFile")}</EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  ) : (
                    <>
                      <div className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Badge variant="outline" className="shrink-0">
                            {selectedFile.staged ? t("git.diff.stagedTag") : t("git.diff.unstagedTag")}
                          </Badge>
                          <span className="truncate font-mono text-xs font-medium">{selectedFile.path}</span>
                          {loadingDiffSlow && diffResult ? <Spinner className="size-3" /> : null}
                        </div>
                        <ToggleGroup
                          variant="outline"
                          size="xs"
                          spacing={0}
                          value={[diffMode]}
                          onValueChange={(values) => {
                            const next = values[0];
                            if (next === "unified" || next === "split") setDiffMode(next);
                          }}
                        >
                          <ToggleGroupItem value="unified" className="gap-1">
                            <Rows2 className="size-3" />
                            <span>{t("git.diff.unified")}</span>
                          </ToggleGroupItem>
                          <ToggleGroupItem value="split" className="gap-1">
                            <Columns2 className="size-3" />
                            <span>{t("git.diff.split")}</span>
                          </ToggleGroupItem>
                        </ToggleGroup>
                      </div>

                      {loadingDiff && !diffResult ? (
                        <div className="flex flex-1 items-center justify-center">
                          {loadingDiffSlow ? <Spinner className="size-4" /> : null}
                        </div>
                      ) : diffError !== null ? (
                        <div role="alert" className="break-words p-3 text-xs text-destructive">
                          {diffError}
                        </div>
                      ) : diffResult?.kind === "too_large" ? (
                        <Empty className="flex-1 border-0">
                          <EmptyHeader>
                            <EmptyDescription className="text-xs">
                              {t("git.empty.tooLarge", {
                                size: diffResult.size.toLocaleString(),
                                limit: diffResult.limit.toLocaleString(),
                              })}
                            </EmptyDescription>
                          </EmptyHeader>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => actions.openExternal(diffResult.absolutePath)}
                          >
                            {t("git.diff.openExternal")}
                          </Button>
                        </Empty>
                      ) : diffResult?.kind === "binary" ? (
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
                          expandGapLabel={(count) => t("git.diff.expandGap", { count })}
                          {...(!selectedFile.staged && actions.readFileLines !== undefined
                            ? {
                                onExpandGap: async (gap) => {
                                  const lines = await actions.readFileLines?.(projectId, selectedFile.path);
                                  if (lines === null || lines === undefined) return [];
                                  return lines.slice(Math.max(0, gap.newStart - 1), gap.newEnd);
                                },
                              }
                            : {})}
                          renderHunkHeaderActions={(hunkIndex) => (
                            <>
                              {!selectedFile.staged && !selectedFile.untracked ? (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  className="text-muted-foreground hover:text-destructive"
                                  disabled={!connected || busyAction !== null || loadingDiff}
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
                                disabled={!connected || busyAction !== null || loadingDiff}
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
              </ResizablePanel>
            </ResizablePanelGroup>
          )}
        </div>
      ) : null}

      {/* Sub-view 2: Branches */}
      {subView === "branches" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
          <div className="flex items-center gap-2">
            <Input
              aria-label={t("git.branch.createPlaceholder")}
              value={newBranchName}
              onChange={(event) => setNewBranchName(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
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

          {!connected || usageStatus !== "ready" ? (
            <p role="status" className="text-xs text-muted-foreground">
              {t(connected && usageStatus === "loading" ? "git.usage.loading" : "git.usage.unknown")}
            </p>
          ) : worktreesList.length === 0 ? (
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
                    <WorktreeUsage usage={wt.usage} t={t} />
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
      <ConfirmDialog
        open={discardTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDiscardTarget(null);
        }}
        title={t("git.discard.title")}
        description={t("git.discard.description", { path: discardTarget ?? "" })}
        cancelLabel={t("git.discard.cancel")}
        confirmLabel={t("git.discard.confirm")}
        confirmVariant="destructive"
        className="sm:max-w-md"
        onConfirm={() => {
          const target = discardTarget;
          if (target === null) return;
          return runAction(
            `discard:${target}`,
            () => actions.discard(projectId, [target]),
            t("git.toast.discarded", { path: target }),
          );
        }}
      />

      {/* Discard hunk confirmation dialog */}
      <ConfirmDialog
        open={discardHunkTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDiscardHunkTarget(null);
        }}
        title={t("git.discardHunk.title")}
        description={t("git.discardHunk.description", { path: discardHunkTarget?.path ?? "" })}
        cancelLabel={t("git.discard.cancel")}
        confirmLabel={t("git.action.discardHunk")}
        confirmVariant="destructive"
        className="sm:max-w-md"
        onConfirm={() => {
          const target = discardHunkTarget;
          if (target === null) return;
          return runAction(
            `discardHunk:${target.hunkIndex}`,
            () => actions.discardHunk(projectId, target.path, target.hunkIndex, target.hunkHash),
            t("git.toast.hunkDiscarded"),
          );
        }}
      />

      {/* Remove worktree confirmation dialog (initialFocus always on Cancel, never on Force switch) */}
      <ConfirmDialog
        open={removeWorktreeTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRemoveWorktreeTarget(null);
            setForceRemoveWorktree(false);
          }
        }}
        title={t("git.worktree.removeTitle")}
        description={t("git.worktree.removeDesc", { path: removeWorktreeTarget ?? "" })}
        cancelLabel={t("git.worktree.cancel")}
        confirmLabel={t("git.worktree.removeConfirm")}
        confirmVariant={forceRemoveWorktree ? "destructive-solid" : "destructive"}
        className="sm:max-w-md"
        onConfirm={() => {
          const target = removeWorktreeTarget;
          const force = forceRemoveWorktree;
          if (target === null) return;
          return runAction(
            `removeWt:${target}`,
            () => actions.removeWorktree(projectId, target, force),
            t("git.toast.worktreeRemoved"),
          );
        }}
      >
        <div className="flex items-center justify-between gap-2 py-1">
          <Label htmlFor="sokami-wt-force-remove" className="cursor-pointer text-xs text-muted-foreground">
            {t("git.worktree.removeForce")}
          </Label>
          <Switch id="sokami-wt-force-remove" checked={forceRemoveWorktree} onCheckedChange={setForceRemoveWorktree} />
        </div>
      </ConfirmDialog>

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
