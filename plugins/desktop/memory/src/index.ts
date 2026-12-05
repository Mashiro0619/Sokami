// Desktop plugin `memory`: Settings page for transparent Markdown memory, tombstones, and optional distillation.

import type { Context } from "@deepseek-ai/cordis";
import type { MemoryTombstoneId, ModelId, ProjectId, SessionId } from "@sokami/contracts";
// Type only: brings in desktop services, slots, and Host protocol declarations.
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-models";
import type {} from "@sokami/desktop-native";
import type { Target } from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-slots";
import type { MemoryScope, MemoryType } from "@sokami/host-memory/protocol";
import { createStore } from "@sokami/store";
import { z } from "zod";
import { MemorySettingsPage, type MemoryViewState } from "./components/memory-settings-page.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

export const name = "memory";
export const inject = ["host", "sessions", "models", "native", "settings", "slots", "i18n"];
export const Config = z.strictObject({});

const EMPTY_SCOPE = { rootDir: "", indexMarkdown: "", items: [] } as const;

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const sessions = ctx.sessions;
  const models = ctx.models;
  const native = ctx.native;
  const settings = ctx.settings;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const distillEnabledSrc = settings.source("memory.distillationEnabled");
  const distillModelSrc = settings.source("memory.distillationModel");

  const resolveContext = (target?: Target | null): { projectId: ProjectId | null; sessionId: SessionId | null } => {
    const t = target ?? sessions.currentSource.getSnapshot().current;
    if (t === null) return { projectId: null, sessionId: null };
    if (t.kind === "new") return { projectId: t.projectId, sessionId: null };
    const found = sessions.list().find((s) => s.id === t.sessionId);
    return { projectId: found?.projectId ?? null, sessionId: t.sessionId };
  };

  const initial = resolveContext();
  const stateStore = createStore<MemoryViewState>({
    loading: false,
    projectId: initial.projectId,
    activeSessionId: initial.sessionId,
    distillationEnabled: distillEnabledSrc.getSnapshot() ?? false,
    distillationModel: distillModelSrc.getSnapshot() ?? null,
    global: EMPTY_SCOPE,
    project: null,
    tombstones: [],
  });

  const syncSettings = (): void => {
    const prev = stateStore.getSnapshot();
    stateStore.set({
      ...prev,
      distillationEnabled: distillEnabledSrc.getSnapshot() ?? false,
      distillationModel: distillModelSrc.getSnapshot() ?? null,
    });
  };
  ctx.effect(() => distillEnabledSrc.subscribe(syncSettings));
  ctx.effect(() => distillModelSrc.subscribe(syncSettings));

  const connectedStore = createStore<boolean>(host.connection.getSnapshot().state === "connected");
  ctx.effect(() =>
    host.connection.subscribe(() => {
      connectedStore.set(host.connection.getSnapshot().state === "connected");
    }),
  );

  let cachedProjectId: ProjectId | null | undefined;
  let cachedSessionId: SessionId | null | undefined;
  let reloadGen = 0;

  const reload = async (override?: { projectId: ProjectId | null; sessionId: SessionId | null }): Promise<void> => {
    const gen = ++reloadGen;
    const current = override ?? resolveContext();
    cachedProjectId = current.projectId;
    cachedSessionId = current.sessionId;
    if (host.connection.getSnapshot().state !== "connected") {
      stateStore.set({
        ...stateStore.getSnapshot(),
        projectId: current.projectId,
        activeSessionId: current.sessionId,
      });
      return;
    }

    stateStore.set({
      ...stateStore.getSnapshot(),
      loading: true,
      projectId: current.projectId,
      activeSessionId: current.sessionId,
    });
    try {
      const [globalRes, projectRes, tombstonesRes] = await Promise.all([
        host.request("memory/list", { scope: "global" }),
        current.projectId !== null
          ? host.request("memory/list", { scope: "project", projectId: current.projectId })
          : Promise.resolve(null),
        host.request("memory/listTombstones", {}),
      ]);
      if (gen !== reloadGen) return;
      stateStore.set({
        ...stateStore.getSnapshot(),
        loading: false,
        projectId: current.projectId,
        activeSessionId: current.sessionId,
        global: globalRes,
        project: projectRes,
        tombstones: tombstonesRes.tombstones,
      });
    } catch {
      if (gen !== reloadGen) return;
      stateStore.set({ ...stateStore.getSnapshot(), loading: false });
    }
  };

  host.onConnected(() => {
    void reload();
  });
  host.onNotification("memory/updated", () => {
    void reload();
  });
  ctx.effect(() =>
    sessions.currentSource.subscribe(() => {
      const next = resolveContext();
      if (next.projectId !== cachedProjectId || next.sessionId !== cachedSessionId) {
        void reload(next);
      }
    }),
  );

  let memoryDirty = false;
  ctx.effect(() =>
    settings.registerPageGuard("memory", {
      isDirty: () => memoryDirty,
      discard: () => {
        memoryDirty = false;
      },
    }),
  );

  ctx.slots.register(
    {
      name: "settings.page",
      key: "memory",
      order: 30,
      meta: {
        title: "memory.settings.title",
        icon: "Brain",
        keywords: "memory.settings.keywords",
      },
      inject: () => ({
        sources: {
          state: stateStore,
          connected: connectedStore,
          providers: models.providersSource,
        },
        onDirtyChange: (dirty: boolean) => {
          memoryDirty = dirty;
        },
        onReload: () => reload(),
        onSetDistillationEnabled: async (enabled: boolean) => {
          await settings.set("memory.distillationEnabled", enabled);
        },
        onSetDistillationModel: async (modelId: ModelId | null) => {
          await settings.set("memory.distillationModel", modelId);
        },
        onRead: async (scope: MemoryScope, slug: string, projectIdOverride?: ProjectId | null) => {
          const projectId = scope === "project" ? (projectIdOverride ?? stateStore.getSnapshot().projectId) : null;
          const { document } = await host.request("memory/read", { scope, projectId, slug });
          return document;
        },
        onWrite: async (input: {
          scope: MemoryScope;
          projectId?: ProjectId | null;
          slug: string;
          name: string;
          description: string;
          type: MemoryType;
          body: string;
        }) => {
          const projectId = input.scope === "project" ? (input.projectId ?? stateStore.getSnapshot().projectId) : null;
          await host.request("memory/write", {
            scope: input.scope,
            projectId,
            slug: input.slug,
            name: input.name,
            description: input.description,
            type: input.type,
            body: input.body,
          });
          await reload();
        },
        onDelete: async (scope: MemoryScope, slug: string, projectIdOverride?: ProjectId | null) => {
          const projectId = scope === "project" ? (projectIdOverride ?? stateStore.getSnapshot().projectId) : null;
          await host.request("memory/delete", { scope, projectId, slug });
          await reload();
        },
        onClearTombstone: async (id: MemoryTombstoneId) => {
          await host.request("memory/clearTombstone", { id });
          await reload();
        },
        onDistillActiveSession: async () => {
          const sessionId = stateStore.getSnapshot().activeSessionId;
          if (sessionId === null) return { savedCount: 0, skippedTombstoneCount: 0 };
          const result = await host.request("memory/distillSession", { sessionId });
          await reload();
          return result;
        },
        onOpenPath: (path: string) => {
          void native.shell.showItemInFolder(path);
        },
        onOpenScopeDir: async (scope: MemoryScope, projectIdOverride?: ProjectId | null) => {
          const projectId = scope === "project" ? (projectIdOverride ?? stateStore.getSnapshot().projectId) : null;
          const res = await host.request("memory/list", { scope, projectId, ensureDir: true });
          void native.shell.showItemInFolder(res.rootDir);
        },
      }),
    },
    MemorySettingsPage,
  );
}
