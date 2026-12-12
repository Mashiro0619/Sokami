// Desktop plugin `git`: Git workbench tab with per-file/hunk staging, AI commit generation, branches, and worktrees.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
// Type-only imports bring in `ctx.panel`, `ctx.files`, `ctx.sessions`, and Host RPC/notification contracts.
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-files";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/host-changes/protocol";
import type {} from "@sokami/host-git/protocol";
import type {} from "@sokami/host-workspace/protocol";
import { createStore } from "@sokami/store";
import { z } from "zod";
import { createCommitDrafts } from "./commit-drafts.ts";
import { type GitPanelActions, GitPanelTab, type GitPanelTabDeps } from "./components/git-panel-tab.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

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

  const activeWorktreeCwd = (projectId: ProjectId): string | undefined => {
    const cur = sessions.currentSource.getSnapshot().current;
    if (cur?.kind !== "session") return undefined;
    const summary = sessions.list().find((s) => s.id === cur.sessionId);
    if (summary?.projectId !== projectId) return undefined;
    return summary.worktree?.path;
  };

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
    if (projectId !== null) scheduleRefresh(projectId);
  });
  host.onNotification("changes/updated", () => {
    scheduleRefresh("*");
  });
  ctx.effect(() =>
    sessions.currentSource.subscribe(() => {
      scheduleRefresh("*");
    }),
  );
  ctx.effect(() => {
    const onFocus = (): void => {
      scheduleRefresh("*");
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  });

  const cwdOf = (projectId: ProjectId): { cwd?: string } => {
    const cwd = activeWorktreeCwd(projectId);
    return cwd === undefined ? {} : { cwd };
  };

  const actions: GitPanelActions = {
    status: (projectId) => host.request("git/status", { projectId, ...cwdOf(projectId) }),
    diff: (projectId, path, staged) => host.request("git/diff", { projectId, path, staged, ...cwdOf(projectId) }),
    readFileLines: async (projectId, relPath) => {
      const cur = sessions.currentSource.getSnapshot().current;
      const activeSessionId = cur?.kind === "session" ? cur.sessionId : undefined;
      const res = await host.request("workspace/readFile", {
        projectId,
        ...(activeSessionId !== undefined ? { sessionId: activeSessionId } : {}),
        relPath,
      });
      return res.kind === "text" ? res.text.split(/\r?\n/) : null;
    },
    stage: async (projectId, options) => {
      await host.request("git/stage", { projectId, ...options, ...cwdOf(projectId) });
    },
    unstage: async (projectId, options) => {
      await host.request("git/unstage", { projectId, ...options, ...cwdOf(projectId) });
    },
    stageHunk: async (projectId, path, hunkIndex, hunkHash) => {
      await host.request("git/stageHunk", { projectId, path, hunkIndex, hunkHash, ...cwdOf(projectId) });
    },
    unstageHunk: async (projectId, path, hunkIndex, hunkHash) => {
      await host.request("git/unstageHunk", { projectId, path, hunkIndex, hunkHash, ...cwdOf(projectId) });
    },
    discardHunk: async (projectId, path, hunkIndex, hunkHash) => {
      await host.request("git/discardHunk", { projectId, path, hunkIndex, hunkHash, ...cwdOf(projectId) });
    },
    discard: async (projectId, paths) => {
      await host.request("git/discard", { projectId, paths, ...cwdOf(projectId) });
    },
    generateCommitMessage: async (projectId, cwd) => {
      const current = sessions.currentSource.getSnapshot().current;
      const activeModelId = current?.kind === "session" ? sessions.get(current.sessionId)?.modelId : undefined;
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
    branches: (projectId) => host.request("git/branches", { projectId, ...cwdOf(projectId) }),
    checkout: async (projectId, branch) => {
      await host.request("git/checkout", { projectId, branch, ...cwdOf(projectId) });
    },
    createBranch: async (projectId, branchName, checkout = true) => {
      await host.request("git/createBranch", { projectId, name: branchName, checkout, ...cwdOf(projectId) });
    },
    fetch: async (projectId) => (await host.request("git/fetch", { projectId, ...cwdOf(projectId) })).output,
    pull: async (projectId) => (await host.request("git/pull", { projectId, ...cwdOf(projectId) })).output,
    push: async (projectId, setUpstream) =>
      (
        await host.request("git/push", {
          projectId,
          ...(setUpstream !== undefined ? { setUpstream } : {}),
          ...cwdOf(projectId),
        })
      ).output,
    worktrees: async (projectId) => (await host.request("git/worktrees", { projectId })).worktrees,
    createWorktree: (projectId, input) => host.request("git/createWorktree", { projectId, ...input }),
    removeWorktree: async (projectId, path, force) => {
      await host.request("git/removeWorktree", { projectId, path, ...(force !== undefined ? { force } : {}) });
    },
    openExternal: (path) => panel.openInPreferredIde(path),
    openInEditor: (projectId, relPath) => {
      files.openFile(projectId, relPath);
    },
  };

  const deps: GitPanelTabDeps = {
    connectionSource: host.connection,
    refreshVersionsSource: refreshStore,
    draftFor: createCommitDrafts(),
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
