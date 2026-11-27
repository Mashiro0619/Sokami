// Desktop plugin `git`: Git workbench tab with per-file/hunk staging, AI commit generation, branches, and worktrees.

import type { Context } from "@deepseek-ai/cordis";
// Type-only imports bring in `ctx.panel`, `ctx.files`, and Host RPC/notification contracts.
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-files";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/host-changes/protocol";
import type {} from "@sokami/host-git/protocol";
import type {} from "@sokami/host-workspace/protocol";
import { createStore } from "@sokami/store";
import { z } from "zod";
import { type GitPanelActions, GitPanelTab, type GitPanelTabDeps } from "./components/git-panel-tab.tsx";
import { zhCN } from "./locales/zh-CN.ts";

export {
  combineUnstagedEntries,
  countGitChanges,
  formatGitError,
  resolveSelectedGitFile,
  sortBranches,
  statusColorClass,
  statusLabel,
  statusLetter,
} from "./helpers.ts";

export const name = "git";
export const inject = ["host", "panel", "files", "i18n"];

export const Config = z.strictObject({});

const GIT_TAB_KIND = "git.panel";
const GIT_TAB_KEY = "repo";

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const panel = ctx.panel;
  const files = ctx.files;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);

  // Debounced per-project refresh map (`"*"` for session-level `changes/updated`, `projectId` for `workspace/changed`).
  const refreshStore = createStore<Readonly<Record<string, number>>>({});
  const pendingKeys = new Set<string>();

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleRefresh = (scopeKey: string): void => {
    pendingKeys.add(scopeKey);
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const keys = Array.from(pendingKeys);
      pendingKeys.clear();
      refreshStore.update((prev) => {
        const next: Record<string, number> = { ...prev };
        for (const k of keys) next[k] = (next[k] ?? 0) + 1;
        return next;
      });
    }, 250);
  };

  ctx.effect(() => () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    pendingKeys.clear();
  });

  host.onNotification("workspace/changed", ({ projectId }) => {
    scheduleRefresh(projectId);
  });
  host.onNotification("changes/updated", () => {
    scheduleRefresh("*");
  });

  const actions: GitPanelActions = {
    status: (projectId) => host.request("git/status", { projectId }),
    diff: (projectId, path, staged) => host.request("git/diff", { projectId, path, staged }),
    stage: async (projectId, options) => {
      await host.request("git/stage", { projectId, ...options });
    },
    unstage: async (projectId, options) => {
      await host.request("git/unstage", { projectId, ...options });
    },
    stageHunk: async (projectId, path, hunkIndex) => {
      await host.request("git/stageHunk", { projectId, path, hunkIndex });
    },
    unstageHunk: async (projectId, path, hunkIndex) => {
      await host.request("git/unstageHunk", { projectId, path, hunkIndex });
    },
    discard: async (projectId, paths) => {
      await host.request("git/discard", { projectId, paths });
    },
    generateCommitMessage: async (projectId) => {
      const res = await host.request("git/generateCommitMessage", { projectId });
      return res.message;
    },
    commit: (projectId, message) => host.request("git/commit", { projectId, message }),
    branches: (projectId) => host.request("git/branches", { projectId }),
    checkout: async (projectId, branch) => {
      await host.request("git/checkout", { projectId, branch });
    },
    createBranch: async (projectId, branchName, checkout = true) => {
      await host.request("git/createBranch", { projectId, name: branchName, checkout });
    },
    fetch: async (projectId) => (await host.request("git/fetch", { projectId })).output,
    pull: async (projectId) => (await host.request("git/pull", { projectId })).output,
    push: async (projectId, setUpstream) =>
      (await host.request("git/push", { projectId, ...(setUpstream !== undefined ? { setUpstream } : {}) })).output,
    worktrees: async (projectId) => (await host.request("git/worktrees", { projectId })).worktrees,
    createWorktree: (projectId, input) => host.request("git/createWorktree", { projectId, ...input }),
    removeWorktree: async (projectId, path, force) => {
      await host.request("git/removeWorktree", { projectId, path, ...(force !== undefined ? { force } : {}) });
    },
    openInEditor: (projectId, relPath) => {
      files.openFile(projectId, relPath);
    },
  };

  const deps: GitPanelTabDeps = {
    connectionSource: host.connection,
    refreshVersionsSource: refreshStore,
    t: i18n.t,
    actions,
  };

  panel.registerKind({
    kind: GIT_TAB_KIND,
    icon: "GitBranch",
    title: () => i18n.t("git.panel.title"),
    component: GitPanelTab,
    deps,
    launcher: {
      id: "git-panel",
      order: 25,
      label: () => i18n.t("git.panel.launcher"),
      defaultKey: GIT_TAB_KEY,
      defaultParams: (scope) => (scope.projectId !== null ? { projectId: scope.projectId } : {}),
      enabled: (scope) => scope.projectId !== null,
    },
  });
}
