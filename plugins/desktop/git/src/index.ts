// Desktop plugin `git`: Git workbench tab with per-file/hunk staging, AI commit generation, branches, and worktrees.

import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@sokami/contracts";
// Type-only imports bring in `ctx.panel`, `ctx.files`, `ctx.sessions`, and Host RPC/notification contracts.
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-files";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/host-changes/protocol";
import type {} from "@sokami/host-git/protocol";
import type {} from "@sokami/host-workspace/protocol";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { createCommitDrafts } from "./commit-drafts.ts";
import { type GitPanelActions, GitPanelTab, type GitPanelTabDeps } from "./components/git-panel-tab.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createGitRefreshQueue, workspaceKey } from "./refresh.ts";

export {
  combineUnstagedEntries,
  countGitChanges,
  resolveSelectedGitFile,
  sortBranches,
  statusLetter,
} from "./helpers.ts";

export const name = "git";
export const inject = ["host", "panel", "files", "sessions", "i18n"];

export const Config = z.strictObject({});

const GIT_TAB_KIND = "git.panel";
const GIT_TAB_KEY = "repo";

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const panel = ctx.panel;
  const files = ctx.files;
  const sessions = ctx.sessions;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const refresh = createGitRefreshQueue();
  ctx.effect(() => refresh.dispose);
  host.onNotification("workspace/changed", ({ projectId, sessionId, paths }) => {
    if (!projectId) return;
    const tree = sessionId ? sessions.get(sessionId)?.worktree : undefined;
    refresh.request(workspaceKey(projectId, tree?.path), paths);
  });
  host.onNotification("changes/updated", ({ sessionId }) => {
    const summary = sessions.get(sessionId);
    if (summary?.projectId) refresh.request(workspaceKey(summary.projectId, summary.worktree?.path));
  });
  ctx.effect(() => {
    const focus = () => refresh.request("*", undefined, true);
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  });

  // Bind every command to the panel. The focused session may already have changed by the time a callback runs.
  const actionsFor = (worktree: string | null, sessionId: SessionId | null): GitPanelActions => {
    const target = worktree === null ? {} : { cwd: worktree };
    return {
      status: (projectId) => host.request("git/status", { projectId, ...target }),
      diff: (projectId, path, staged, signal) =>
        host.request("git/diff", { projectId, path, staged, ...target }, { signal }),
      readFileLines: async (projectId, relPath) => {
        const res = await host.request("workspace/readFile", {
          projectId,
          ...(sessionId !== null ? { sessionId } : {}),
          relPath,
        });
        return res.kind === "text" ? res.text.split(/\r?\n/) : null;
      },
      stage: async (projectId, options) => {
        await host.request("git/stage", { projectId, ...options, ...target });
      },
      unstage: async (projectId, options) => {
        await host.request("git/unstage", { projectId, ...options, ...target });
      },
      stageHunk: async (projectId, path, hunkIndex, hunkHash) => {
        await host.request("git/stageHunk", { projectId, path, hunkIndex, hunkHash, ...target });
      },
      unstageHunk: async (projectId, path, hunkIndex, hunkHash) => {
        await host.request("git/unstageHunk", { projectId, path, hunkIndex, hunkHash, ...target });
      },
      discardHunk: async (projectId, path, hunkIndex, hunkHash) => {
        await host.request("git/discardHunk", { projectId, path, hunkIndex, hunkHash, ...target });
      },
      discard: async (projectId, paths) => {
        await host.request("git/discard", { projectId, paths, ...target });
      },
      generateCommitMessage: async (projectId, cwd) => {
        const activeModelId = sessionId ? sessions.get(sessionId)?.modelId : undefined;
        const res = await host.request("git/generateCommitMessage", {
          projectId,
          ...(activeModelId !== undefined && activeModelId !== null ? { modelId: activeModelId } : {}),
          cwd,
        });
        return res;
      },
      commit: (projectId, cwd, message, expectedSnapshot) =>
        host.request("git/commit", {
          projectId,
          message,
          ...(expectedSnapshot !== undefined ? { expectedSnapshot } : {}),
          cwd,
        }),
      branches: (projectId) => host.request("git/branches", { projectId, ...target }),
      checkout: async (projectId, branch) => {
        await host.request("git/checkout", { projectId, branch, ...target });
      },
      createBranch: async (projectId, branchName, checkout = true) => {
        await host.request("git/createBranch", { projectId, name: branchName, checkout, ...target });
      },
      fetch: async (projectId) => (await host.request("git/fetch", { projectId, ...target })).output,
      pull: async (projectId) => (await host.request("git/pull", { projectId, ...target })).output,
      push: async (projectId, setUpstream) =>
        (
          await host.request("git/push", {
            projectId,
            ...(setUpstream !== undefined ? { setUpstream } : {}),
            ...target,
          })
        ).output,
      worktrees: async (projectId, includeUsage) =>
        (await host.request("git/worktrees", { projectId, includeUsage })).worktrees,
      createWorktree: (projectId, input) => host.request("git/createWorktree", { projectId, ...input }),
      removeWorktree: async (projectId, path, force) => {
        const result = await host.request("git/removeWorktree", {
          projectId,
          path,
          ...(force !== undefined ? { force } : {}),
        });
        if (result.backupPath)
          toast.info(i18n.t("git.toast.worktreeBackup", { path: result.backupPath }), {
            duration: 15000,
            closeButton: true,
          });
      },
      openExternal: (path) => panel.openInPreferredIde(path),
      openInEditor: (projectId, relPath) => {
        files.openFile(projectId, relPath, sessionId ? { sessionId } : undefined);
      },
    };
  };

  const deps: GitPanelTabDeps = {
    connectionSource: host.connection,
    refreshVersionsSource: refresh.store,
    draftFor: createCommitDrafts(),
    t: i18n.t,
    actionsFor,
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
