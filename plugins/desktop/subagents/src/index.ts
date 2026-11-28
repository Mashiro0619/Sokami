// Desktop plugin `subagents`: live subagent coordination strip, approval bubbling, and Git Worktree management controls.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId, SessionId } from "@sokami/contracts";
// Type only: brings in desktop services, slots, and Host protocol declarations.
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-models";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-slots";
import type { GitIntegrateStrategy } from "@sokami/host-git/protocol";
import type {} from "@sokami/host-sessions/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";
import { createStore } from "@sokami/store";
import { z } from "zod";
import { SubagentApprovalNotice, SubagentHeader } from "./components/subagent-bar.tsx";
import { WorktreeNewButton } from "./components/worktree-new-button.tsx";
import { zhCN } from "./locales/zh-CN.ts";

export const name = "subagents";
export const inject = ["host", "sessions", "models", "slots", "i18n"];
export const Config = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const sessions = ctx.sessions;
  const models = ctx.models;
  ctx.i18n.register("zh-CN", zhCN);

  const subagentsStore = createStore<readonly SubagentInfo[]>([]);
  const connectedStore = createStore<boolean>(host.connection.getSnapshot().state === "connected");
  ctx.effect(() =>
    host.connection.subscribe(() => {
      connectedStore.set(host.connection.getSnapshot().state === "connected");
    }),
  );

  let reloadGen = 0;
  const reloadSubagents = async (): Promise<void> => {
    if (host.connection.getSnapshot().state !== "connected") return;
    const gen = ++reloadGen;
    try {
      const res = await host.request("subagents/list", {});
      if (gen !== reloadGen) return;
      subagentsStore.set(res.subagents);
    } catch {
      // Ignore transient errors while disconnected.
    }
  };

  host.onConnected(() => {
    void reloadSubagents();
  });
  host.onNotification("subagents/updated", () => {
    void reloadSubagents();
  });
  host.onNotification("session/updated", () => {
    void reloadSubagents();
  });
  host.onNotification("session/removed", () => {
    void reloadSubagents();
  });

  ctx.slots.register(
    {
      name: "composer.notice",
      id: "subagent-approval",
      order: 5,
      inject: () => ({
        subagentsSource: subagentsStore,
        onOpenSession: (sessionId: SessionId) => {
          sessions.open(sessionId);
        },
      }),
    },
    SubagentApprovalNotice,
  );

  ctx.slots.register(
    {
      name: "composer.header",
      id: "subagent-header",
      order: 20,
      inject: () => ({
        sessionsSource: sessions.listSource,
        panesSource: sessions.panesSource,
        subagentsSource: subagentsStore,
        connectedSource: connectedStore,
        onOpenSession: (sessionId: SessionId) => {
          sessions.open(sessionId);
        },
        onBackToParent: (parentSessionId: SessionId, childSessionId: SessionId) => {
          const panes = sessions.panesSource.getSnapshot();
          const primaryId = panes.primary.target?.kind === "session" ? panes.primary.target.sessionId : null;
          const secondaryId = panes.secondary?.target?.kind === "session" ? panes.secondary.target.sessionId : null;
          if (primaryId === parentSessionId && secondaryId === childSessionId) {
            sessions.closeSplit();
            return;
          }
          sessions.open(parentSessionId);
        },
        onStopAll: async (parentSessionId: SessionId) => {
          const res = await host.request("subagents/stopAll", { parentSessionId });
          await reloadSubagents();
          return res.stoppedCount;
        },
        onInspectWorktree: (projectId: ProjectId, path: string, baseBranch?: string) =>
          host.request("git/inspectWorktree", {
            projectId,
            path,
            ...(baseBranch === undefined ? {} : { baseBranch }),
          }),
        onIntegrateWorktree: (
          projectId: ProjectId,
          path: string,
          targetBranch: string | undefined,
          strategy: GitIntegrateStrategy,
        ) =>
          host.request("git/integrateWorktree", {
            projectId,
            path,
            ...(targetBranch === undefined ? {} : { targetBranch }),
            strategy,
          }),
        onCleanupWorktree: async (sessionId: SessionId, projectId: ProjectId, path: string, force: boolean) => {
          await host.request("git/cleanupManagedWorktree", { projectId, path, deleteBranch: true, force });
          await host.request("session/updateMeta", { sessionId, worktree: null });
        },
      }),
    },
    SubagentHeader,
  );

  ctx.slots.register(
    {
      name: "composer.controls",
      id: "worktree-new-session",
      order: 35,
      inject: () => ({
        connectedSource: connectedStore,
        onCreateWorktreeSession: async (projectId: ProjectId) => {
          const sel = models.defaultSelection();
          if (sel === null) {
            throw new Error(ctx.i18n.t("subagents.newWorktree.noDefaultModel"));
          }
          const { session } = await host.request("subagents/createWorktreeSession", {
            projectId,
            modelId: sel.modelId,
            ...(sel.protocol === undefined ? {} : { protocol: sel.protocol }),
            reasoning: sel.reasoning,
          });
          sessions.open(session.id);
          return session.worktree?.branch ?? "";
        },
      }),
    },
    WorktreeNewButton,
  );
}
