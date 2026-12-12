// Desktop plugin `subagents`: live subagent coordination strip, approval bubbling, and Git Worktree management controls.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ModelId, ProjectId, SessionId, WorktreeId } from "@sokami/contracts";
// Type only: brings in desktop services, slots, and Host protocol declarations.
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-conversation";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-models";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-slots";
import type { GitIntegrateStrategy } from "@sokami/host-git/protocol";
import type {} from "@sokami/host-sessions/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";
import { createStore, type Source } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { SubagentApprovalNotice, SubagentHeader } from "./components/subagent-bar.tsx";
import { type SubagentsSettingsInjected, SubagentsSettingsSection } from "./components/subagents-settings-section.tsx";
import { WorktreeNewButton } from "./components/worktree-new-button.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

export interface SubagentsClient {
  /** Authoritative live list of subagent records mirrored from `subagents/list`. */
  readonly listSource: Source<readonly SubagentInfo[]>;
  /** Triggers a manual refresh against Host `subagents/list`. */
  reload(): Promise<void>;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    subagents: SubagentsClient;
  }
}

class SubagentsService extends Service implements SubagentsClient {
  readonly listSource: Source<readonly SubagentInfo[]>;
  private readonly reloadFn: () => Promise<void>;

  constructor(ctx: Context, listSource: Source<readonly SubagentInfo[]>, reloadFn: () => Promise<void>) {
    super(ctx, "subagents");
    this.listSource = listSource;
    this.reloadFn = reloadFn;
  }

  reload(): Promise<void> {
    return this.reloadFn();
  }
}

export const name = "subagents";
export const inject = ["host", "sessions", "models", "settings", "slots", "i18n"];
export const Config = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const sessions = ctx.sessions;
  const models = ctx.models;
  const settings = ctx.settings;
  ctx.i18n.register("zh-CN", zhCN);
  ctx.i18n.register("en-US", enUS);

  const subagentsStore = createStore<readonly SubagentInfo[]>([]);
  const connectedStore = createStore<boolean>(host.connection.getSnapshot().state === "connected");
  ctx.effect(() =>
    host.connection.subscribe(() => {
      connectedStore.set(host.connection.getSnapshot().state === "connected");
    }),
  );

  let reloadGen = 0;
  let alive = true;
  ctx.effect(() => () => {
    alive = false;
  });
  const reloadSubagents = async (): Promise<void> => {
    if (host.connection.getSnapshot().state !== "connected") return;
    const gen = ++reloadGen;
    try {
      const res = await host.request("subagents/list", {});
      if (!alive || gen !== reloadGen) return;
      subagentsStore.set(res.subagents);
    } catch {
      // Ignore transient errors while disconnected.
    }
  };

  new SubagentsService(ctx, subagentsStore, reloadSubagents);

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
        sources: {
          subagents: subagentsStore,
        },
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
        sources: {
          sessions: sessions.listSource,
          panes: sessions.panesSource,
          subagents: subagentsStore,
          connected: connectedStore,
        },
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
        onStopOne: async (sessionId: SessionId) => {
          await host.request("subagents/stop", { sessionId });
          await reloadSubagents();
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
        onReleaseWorktree: async (sessionId: SessionId, expectedWorktreeId: WorktreeId) => {
          await host.request("session/updateMeta", { sessionId, worktree: null, expectedWorktreeId });
        },
        onCleanupWorktree: async (
          sessionId: SessionId,
          projectId: ProjectId,
          path: string,
          force: boolean,
          forceDeleteBranch?: boolean,
        ) => {
          const result = await host.request("git/cleanupManagedWorktree", {
            ownerSessionId: sessionId,
            projectId,
            path,
            deleteBranch: true,
            force,
            ...(forceDeleteBranch === undefined ? {} : { forceDeleteBranch }),
          });
          if (result.backupPath)
            toast.info(ctx.i18n.t("subagents.worktree.backup", { path: result.backupPath }), {
              duration: 15000,
              closeButton: true,
            });
          return { branchDeleted: result.branchDeleted };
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
        sources: {
          connected: connectedStore,
        },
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

  const defaultModelSource = settings.source("subagents.defaultModel");
  const maxConcurrentSource = settings.source("subagents.maxConcurrent");
  const maxDepthSource = settings.source("subagents.maxDepth");
  ctx.slots.register(
    {
      name: "settings.chat.section",
      id: "subagents",
      order: 35,
      inject: (): SubagentsSettingsInjected => ({
        sources: {
          connected: connectedStore,
          providers: models.providersSource,
          defaultModel: defaultModelSource,
          maxConcurrent: maxConcurrentSource,
          maxDepth: maxDepthSource,
        },
        onSetDefaultModel: (modelId: ModelId | null) => settings.set("subagents.defaultModel", modelId),
        onSetMaxConcurrent: (value: number) => settings.set("subagents.maxConcurrent", value),
        onSetMaxDepth: (value: number) => settings.set("subagents.maxDepth", value),
      }),
    },
    SubagentsSettingsSection,
  );
}
