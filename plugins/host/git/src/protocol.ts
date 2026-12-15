// Contract of `@sokami/host-git`: status, file & hunk staging, discard, AI commit messages, branches, remotes, worktrees.
// Types and constants only.

import type { ModelId, ProjectId, SessionId, WorktreeId } from "@sokami/contracts";

export type GitFileStatusKind = "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted";

export interface GitFileEntry {
  readonly path: string;
  readonly origPath?: string;
  readonly status: GitFileStatusKind;
  readonly indexStatus: string;
  readonly worktreeStatus: string;
}

export interface GitStatusResult {
  readonly isRepo: boolean;
  readonly repoRoot?: string;
  readonly branch: string;
  readonly detached: boolean;
  readonly headSha?: string;
  readonly upstream?: string;
  readonly ahead: number;
  readonly behind: number;
  readonly staged: readonly GitFileEntry[];
  readonly unstaged: readonly GitFileEntry[];
  readonly untracked: readonly GitFileEntry[];
  readonly conflicted: readonly GitFileEntry[];
}

export interface GitDiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly string[];
  /** Stable SHA-256 identity of the hunk header and raw patch lines used to guard hunk staging/unstaging. */
  readonly hash: string;
}

export type GitDiffResult = {
  readonly path: string;
  readonly staged: boolean;
  readonly hunks: readonly GitDiffHunk[];
} & (
  | { readonly kind: "text" | "binary" | "empty" }
  | { readonly kind: "too_large"; readonly size: number; readonly limit: number; readonly absolutePath: string }
);

export interface GeneratedCommitMessage {
  readonly message: string;
  /** Fingerprint of repository root, base commit and immutable staged tree. */
  readonly snapshot: string;
  readonly files: number;
  readonly listedFiles: number;
  readonly excerptedFiles: number;
}

export interface GitBranchInfo {
  readonly name: string;
  readonly current: boolean;
  readonly sha: string;
  readonly upstream?: string;
  readonly ahead: number;
  readonly behind: number;
}

export interface GitBranchesResult {
  readonly current: string;
  readonly detached: boolean;
  readonly branches: readonly GitBranchInfo[];
}

export type WorktreeOccupant =
  | { kind: "project" | "terminal"; id: string; title: string }
  | { kind: "job"; id: string; sessionId: SessionId }
  | { kind: "editor" | "offline" | "recovery"; id: string; path: string }
  | { kind: "session"; id: SessionId; title: string; running: boolean; inherited: boolean; parent?: SessionId };

export interface GitWorktreeInfo {
  readonly usage?: readonly WorktreeOccupant[];
  readonly path: string;
  readonly head: string;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly main: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
}

export interface WorktreeRemoval {
  readonly ok: true;
  readonly backupRef?: string;
  readonly backupPath?: string;
}

export type GitIntegrateStrategy = "merge" | "squash" | "cherry_pick" | "patch";

export interface ManagedWorktreeCreateResult {
  readonly worktreeId: WorktreeId;
  readonly path: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly headSha: string;
  readonly mainDirtyWarning: boolean;
  /** Deterministic port in `10000..=19999` allocated for parallel worktree dev servers. */
  readonly hashPort?: number;
  /** Count of gitignored files copied via `.worktreeinclude` (COW + mtime preserved). */
  readonly copiedIgnoredFiles?: number;
  /** Optional unexecuted `.sokami/worktree-hooks.json` plan discovered on main root (with approval digest; F-P1-48). */
  readonly hookPlan?: {
    readonly postCreate: readonly string[];
    readonly preRemove: readonly string[];
    readonly digest: string;
  };
}

export interface ManagedWorktreeInspectResult {
  readonly path: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly changedFiles: readonly { readonly path: string; readonly status: string }[];
  readonly diffStat: string;
}

export interface ManagedWorktreeIntegrateResult {
  readonly ok: boolean;
  readonly strategy: GitIntegrateStrategy;
  readonly targetBranch: string;
  readonly mergedSha?: string;
  readonly autoCommitted?: boolean;
  readonly conflicts?: readonly string[];
  readonly message: string;
}

export const GitErrorCode = {
  projectNotFound: "git.project_not_found",
  notRepo: "git.not_repo",
  invalidArgs: "git.invalid_args",
  nothingToCommit: "git.nothing_to_commit",
  noModel: "git.no_model",
  commandFailed: "git.command_failed",
  dirtyWorktree: "git.dirty_worktree",
  staleIndex: "git.stale_index",
  incompleteMessage: "git.incomplete_message",
  worktreeBusy: "git.worktree_busy",
  staleHunk: "git.stale_hunk",
} as const;
export type GitErrorCode = (typeof GitErrorCode)[keyof typeof GitErrorCode];

declare module "@sokami/contracts" {
  interface Methods {
    "git/status": { params: { projectId: ProjectId; cwd?: string }; result: GitStatusResult };
    "git/diff": {
      params: { projectId: ProjectId; path: string; staged: boolean; cwd?: string };
      result: GitDiffResult;
    };
    "git/stage": {
      params: { projectId: ProjectId; paths?: string[]; all?: boolean; cwd?: string };
      result: { ok: true };
    };
    "git/unstage": {
      params: { projectId: ProjectId; paths?: string[]; all?: boolean; cwd?: string };
      result: { ok: true };
    };
    "git/stageHunk": {
      params: { projectId: ProjectId; path: string; hunkIndex: number; hunkHash: string; cwd?: string };
      result: { ok: true };
    };
    "git/unstageHunk": {
      params: { projectId: ProjectId; path: string; hunkIndex: number; hunkHash: string; cwd?: string };
      result: { ok: true };
    };
    "git/discardHunk": {
      params: { projectId: ProjectId; path: string; hunkIndex: number; hunkHash: string; cwd?: string };
      result: { ok: true };
    };
    "git/discard": { params: { projectId: ProjectId; paths: string[]; cwd?: string }; result: { ok: true } };
    "git/generateCommitMessage": {
      params: { projectId: ProjectId; modelId?: ModelId; cwd?: string };
      result: GeneratedCommitMessage;
    };
    "git/commit": {
      params: { projectId: ProjectId; message: string; amend?: boolean; cwd?: string; expectedSnapshot?: string };
      result: { sha: string; summary: string };
    };
    "git/branches": { params: { projectId: ProjectId; cwd?: string }; result: GitBranchesResult };
    "git/checkout": { params: { projectId: ProjectId; branch: string; cwd?: string }; result: { ok: true } };
    "git/createBranch": {
      params: { projectId: ProjectId; name: string; startPoint?: string; checkout?: boolean; cwd?: string };
      result: { ok: true };
    };
    "git/fetch": { params: { projectId: ProjectId; cwd?: string }; result: { output: string } };
    "git/pull": { params: { projectId: ProjectId; cwd?: string }; result: { output: string } };
    "git/push": { params: { projectId: ProjectId; setUpstream?: boolean; cwd?: string }; result: { output: string } };
    "git/worktrees": {
      params: { projectId: ProjectId; includeUsage?: boolean };
      result: { worktrees: readonly GitWorktreeInfo[] };
    };
    "git/createWorktree": {
      params: {
        projectId: ProjectId;
        path: string;
        branch: string;
        createBranch?: boolean;
        registerAsProject?: boolean;
      };
      result: { path: string; projectId?: ProjectId };
    };
    "git/removeWorktree": {
      params: { projectId: ProjectId; path: string; force?: boolean };
      result: WorktreeRemoval;
    };
    "git/createManagedWorktree": {
      params: { projectId: ProjectId; baseRef?: string; slug?: string };
      result: ManagedWorktreeCreateResult;
    };
    "git/inspectWorktree": {
      params: { projectId: ProjectId; path: string; baseBranch?: string };
      result: ManagedWorktreeInspectResult;
    };
    "git/integrateWorktree": {
      params: {
        projectId: ProjectId;
        path: string;
        targetBranch?: string;
        strategy: GitIntegrateStrategy;
      };
      result: ManagedWorktreeIntegrateResult;
    };
    "git/cleanupManagedWorktree": {
      params: {
        ownerSessionId?: SessionId;
        projectId: ProjectId;
        path: string;
        deleteBranch?: boolean;
        force?: boolean;
        forceDeleteBranch?: boolean;
        baseBranch?: string;
      };
      result: WorktreeRemoval & { branchDeleted: boolean; integrationReason?: string };
    };
  }
}
