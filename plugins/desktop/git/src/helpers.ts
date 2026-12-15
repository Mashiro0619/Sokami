// Pure display and state helpers for `@sokami/desktop-git`.

import type { Translate } from "@sokami/desktop-i18n";
import type { GitBranchInfo, GitFileEntry, GitFileStatusKind, GitStatusResult } from "@sokami/host-git/protocol";
import { businessCode } from "@sokami/rpc";

export interface SelectedGitFile {
  readonly path: string;
  readonly staged: boolean;
  readonly untracked: boolean;
}

/** Total number of distinct changed entries shown in the Git panel badge. */
export function countGitChanges(status: GitStatusResult | null): number {
  if (status === null || !status.isRepo) return 0;
  const unique = new Set<string>();
  for (const item of status.conflicted) unique.add(item.path);
  for (const item of status.staged) unique.add(item.path);
  for (const item of status.unstaged) unique.add(item.path);
  for (const item of status.untracked) unique.add(item.path);
  return unique.size;
}

/** Merges tracked unstaged changes and untracked files in deterministic path order. */
export function combineUnstagedEntries(status: GitStatusResult): readonly GitFileEntry[] {
  return [...status.unstaged, ...status.untracked].sort((a, b) => a.path.localeCompare(b.path));
}

/** Short single-letter indicator used on Git file rows. */
export function statusLetter(kind: GitFileStatusKind): string {
  switch (kind) {
    case "added":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "untracked":
      return "U";
    case "conflicted":
      return "!";
  }
}

/** Semantic color class for a Git status indicator (no hardcoded light/dark classes). */
export function statusColorClass(kind: GitFileStatusKind): string {
  switch (kind) {
    case "added":
    case "untracked":
      return "text-success";
    case "deleted":
    case "conflicted":
      return "text-destructive";
    case "modified":
    case "renamed":
    case "copied":
      return "text-warning";
  }
}

/** Localized human label for a Git file status kind. */
export function statusLabel(t: Translate, kind: GitFileStatusKind): string {
  switch (kind) {
    case "added":
      return t("git.status.added");
    case "modified":
      return t("git.status.modified");
    case "deleted":
      return t("git.status.deleted");
    case "renamed":
      return t("git.status.renamed");
    case "copied":
      return t("git.status.copied");
    case "untracked":
      return t("git.status.untracked");
    case "conflicted":
      return t("git.status.conflicted");
  }
}

/** Sorts branches with current branch first, then alphabetically. */
export function sortBranches(branches: readonly GitBranchInfo[]): readonly GitBranchInfo[] {
  return [...branches].sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** Resolves a user-friendly localized error message for a failed Git RPC call. */
export function formatGitError(t: Translate, error: unknown): string {
  const code = businessCode(error);
  switch (code) {
    case "git.no_model":
      return t("git.error.noModel");
    case "git.nothing_to_commit":
      return t("git.error.nothingToCommit");
    case "git.stale_hunk":
      return t("git.error.staleHunk");
    case "git.stale_index":
      return t("git.error.staleIndex");
    case "git.incomplete_message":
      return t("git.error.incompleteMessage");
    case "git.project_not_found":
      return t("git.error.projectNotFound");
    case "git.not_repo":
      return t("git.error.notRepo");
    case "git.invalid_args":
      return t("git.error.invalidArgs");
    case "git.dirty_worktree":
      return t("git.error.dirtyWorktree");
    case "git.worktree_busy":
      return t("git.error.worktreeBusy");
    default: {
      const reason = error instanceof Error ? error.message : String(error);
      return t("git.error.failed", { reason });
    }
  }
}

/** Validates whether a previously selected file still exists in the refreshed Git status. */
export function resolveSelectedGitFile(
  current: SelectedGitFile | null,
  status: GitStatusResult | null,
): SelectedGitFile | null {
  if (status === null || !status.isRepo) return null;
  if (current !== null) {
    if (current.staged && status.staged.some((entry) => entry.path === current.path)) return current;
    if (!current.staged) {
      if (status.unstaged.some((entry) => entry.path === current.path)) {
        return current.untracked ? { path: current.path, staged: false, untracked: false } : current;
      }
      if (status.untracked.some((entry) => entry.path === current.path)) {
        return current.untracked ? current : { path: current.path, staged: false, untracked: true };
      }
    }
  }
  const firstUnstaged = status.unstaged[0];
  if (firstUnstaged !== undefined) return { path: firstUnstaged.path, staged: false, untracked: false };
  const firstUntracked = status.untracked[0];
  if (firstUntracked !== undefined) return { path: firstUntracked.path, staged: false, untracked: true };
  const firstStaged = status.staged[0];
  if (firstStaged !== undefined) return { path: firstStaged.path, staged: true, untracked: false };
  return null;
}
