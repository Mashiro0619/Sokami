// Desktop plugin `hooks`: Settings management & audit log UI for `@sokami/host-hooks`.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
// Type only: brings in desktop services, slots, and Host protocol declarations.
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-native";
import type { Target } from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-slots";
import type { HookRule, HookSource } from "@sokami/host-hooks/protocol";
import { createStore } from "@sokami/store";
import { z } from "zod";
import { HooksSettingsPage, type HooksViewState } from "./components/hooks-settings-page.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

export const name = "hooks";
export const inject = ["host", "sessions", "native", "settings", "slots", "i18n"];
export const Config = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const sessions = ctx.sessions;
  const native = ctx.native;
  const settings = ctx.settings;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const enabledSrc = settings.source("hooks.enabled");
  const compatSrc = settings.source("hooks.compatClaudeSettings");

  const stateStore = createStore<HooksViewState>({
    loading: false,
    enabled: enabledSrc.getSnapshot() ?? true,
    compatClaudeSettings: compatSrc.getSnapshot() ?? true,
    projectId: null,
    groups: [],
    recentRuns: [],
  });

  const syncSettings = (): void => {
    const prev = stateStore.getSnapshot();
    stateStore.set({
      ...prev,
      enabled: enabledSrc.getSnapshot() ?? true,
      compatClaudeSettings: compatSrc.getSnapshot() ?? true,
    });
  };
  ctx.effect(() => enabledSrc.subscribe(syncSettings));
  ctx.effect(() => compatSrc.subscribe(syncSettings));

  const connectedStore = createStore<boolean>(host.connection.getSnapshot().state === "connected");
  ctx.effect(() =>
    host.connection.subscribe(() => {
      connectedStore.set(host.connection.getSnapshot().state === "connected");
    }),
  );

  const resolveProjectId = (target?: Target | null): ProjectId | null => {
    const t = target ?? sessions.currentSource.getSnapshot().current;
    if (t === null) return null;
    if (t.kind === "new") return t.projectId;
    return sessions.list().find((s) => s.id === t.sessionId)?.projectId ?? null;
  };

  let cachedProjectId: ProjectId | null | undefined;
  let reloadGen = 0;
  const reload = async (projectIdOverride?: ProjectId | null): Promise<void> => {
    if (host.connection.getSnapshot().state !== "connected") return;
    const gen = ++reloadGen;
    const projectId = projectIdOverride !== undefined ? projectIdOverride : resolveProjectId();
    cachedProjectId = projectId;
    stateStore.set({ ...stateStore.getSnapshot(), loading: true });
    try {
      const [listed, runs] = await Promise.all([
        host.request("hooks/list", { projectId }),
        host.request("hooks/recentRuns", { limit: 100 }),
      ]);
      if (gen !== reloadGen) return;
      stateStore.set({
        loading: false,
        enabled: listed.enabled,
        compatClaudeSettings: listed.compatClaudeSettings,
        projectId,
        groups: listed.groups,
        recentRuns: runs.runs,
      });
    } catch {
      if (gen !== reloadGen) return;
      stateStore.set({ ...stateStore.getSnapshot(), loading: false });
    }
  };

  host.onConnected(() => {
    void reload();
  });
  host.onNotification("hooks/updated", () => {
    void reload();
  });
  host.onNotification("hooks/runCompleted", ({ run }) => {
    const prev = stateStore.getSnapshot();
    stateStore.set({
      ...prev,
      recentRuns: [run, ...prev.recentRuns.filter((r) => r.id !== run.id)].slice(0, 100),
    });
  });
  ctx.effect(() =>
    sessions.currentSource.subscribe(() => {
      const nextProj = resolveProjectId();
      if (nextProj !== cachedProjectId) void reload(nextProj);
    }),
  );

  let hooksDirty = false;
  ctx.effect(() =>
    settings.registerPageGuard("hooks", {
      isDirty: () => hooksDirty,
      discard: () => {
        hooksDirty = false;
      },
    }),
  );

  ctx.slots.register(
    {
      name: "settings.page",
      key: "hooks",
      order: 28,
      meta: {
        title: "hooks.settings.title",
        icon: "Webhook",
        keywords: "hooks.settings.keywords",
      },
      inject: () => ({
        sources: {
          state: stateStore,
          connected: connectedStore,
        },
        onDirtyChange: (dirty: boolean) => {
          hooksDirty = dirty;
        },
        onReload: () => reload(),
        onSetEnabled: async (enabled: boolean) => {
          await settings.set("hooks.enabled", enabled);
          await reload();
        },
        onSetCompatClaude: async (enabled: boolean) => {
          await settings.set("hooks.compatClaudeSettings", enabled);
          await reload();
        },
        onSaveGlobal: async (rules: HookRule[]) => {
          await host.request("hooks/saveGlobal", { rules });
          await reload();
        },
        onTrustGlobal: async (digest: string) => {
          await host.request("hooks/trustGlobal", { digest });
          await reload();
        },
        onTrustProject: async (projectId: ProjectId, source: "project_sokami" | "project_claude", digest: string) => {
          await host.request("hooks/trustProject", { projectId, source, digest });
          await reload(projectId);
        },
        onRevokeTrust: async (projectId: ProjectId, source: "project_sokami" | "project_claude") => {
          await host.request("hooks/revokeProjectTrust", { projectId, source });
          await reload(projectId);
        },
        onTestRun: async (rule: HookRule, source: HookSource) => {
          const { run } = await host.request("hooks/testRun", {
            rule,
            source,
            projectId: stateStore.getSnapshot().projectId,
          });
          return run;
        },
        onOpenFile: (path: string) => {
          void native.shell.showItemInFolder(path);
        },
      }),
    },
    HooksSettingsPage,
  );
}
