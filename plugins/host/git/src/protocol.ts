// Contract of `@sokami/host-git`: status, file & hunk staging, discard, AI commit messages, branches, remotes, worktrees.
// Types and constants only.

import type { ModelId, ProjectId } from "@sokami/contracts";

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
}

export interface GitDiffResult {
  readonly path: string;
  readonly staged: boolean;
  readonly binary: boolean;
  readonly hunks: readonly GitDiffHunk[];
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

export interface GitWorktreeInfo {
  readonly path: string;
  readonly head: string;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly main: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
}

export const GitErrorCode = {
  projectNotFound: "git.project_not_found",
  notRepo: "git.not_repo",
  invalidArgs: "git.invalid_args",
  nothingToCommit: "git.nothing_to_commit",
  noModel: "git.no_model",
  commandFailed: "git.command_failed",
} as const;
export type GitErrorCode = (typeof GitErrorCode)[keyof typeof GitErrorCode];

declare module "@sokami/contracts" {
  interface Methods {
    "git/status": { params: { projectId: ProjectId }; result: GitStatusResult };
    "git/diff": { params: { projectId: ProjectId; path: string; staged: boolean }; result: GitDiffResult };
    "git/stage": { params: { projectId: ProjectId; paths?: string[]; all?: boolean }; result: { ok: true } };
    "git/unstage": { params: { projectId: ProjectId; paths?: string[]; all?: boolean }; result: { ok: true } };
    "git/stageHunk": { params: { projectId: ProjectId; path: string; hunkIndex: number }; result: { ok: true } };
    "git/unstageHunk": { params: { projectId: ProjectId; path: string; hunkIndex: number }; result: { ok: true } };
    "git/discard": { params: { projectId: ProjectId; paths: string[] }; result: { ok: true } };
    "git/generateCommitMessage": {
      params: { projectId: ProjectId; modelId?: ModelId };
      result: { message: string };
    };
    "git/commit": {
      params: { projectId: ProjectId; message: string; amend?: boolean };
      result: { sha: string; summary: string };
    };
    "git/branches": { params: { projectId: ProjectId }; result: GitBranchesResult };
    "git/checkout": { params: { projectId: ProjectId; branch: string }; result: { ok: true } };
    "git/createBranch": {
      params: { projectId: ProjectId; name: string; startPoint?: string; checkout?: boolean };
      result: { ok: true };
    };
    "git/fetch": { params: { projectId: ProjectId }; result: { output: string } };
    "git/pull": { params: { projectId: ProjectId }; result: { output: string } };
    "git/push": { params: { projectId: ProjectId; setUpstream?: boolean }; result: { output: string } };
    "git/worktrees": { params: { projectId: ProjectId }; result: { worktrees: readonly GitWorktreeInfo[] } };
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
      result: { ok: true };
    };
  }
}
