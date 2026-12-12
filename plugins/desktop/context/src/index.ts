// Desktop plugin `context`: bottom micro context ring + Popover, Context Inspector overlay,
// 3-layer Prompts & Rules settings page, and Chat settings section for auto-title/compaction/auxiliary models.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId, SessionId } from "@sokami/contracts";
// Type only: brings in slot, service, and Host protocol declarations.
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-conversation";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-models";
import type {} from "@sokami/desktop-native";
import type {} from "@sokami/desktop-projects";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type {} from "@sokami/desktop-slots";
import type {} from "@sokami/host-prompts/protocol";
import type {} from "@sokami/host-sessions/protocol";
import { createStore, watchRemoved } from "@sokami/store";
import { z } from "zod";
import { type ChatAuxSettingsInjected, ChatAuxSettingsSection } from "./components/chat-aux-settings.tsx";
import { type ContextInspectorInjected, ContextInspectorModal } from "./components/context-inspector-modal.tsx";
import { ContextRing, type ContextRingInjected } from "./components/context-ring.tsx";
import { type PromptsSettingsInjected, PromptsSettingsPage } from "./components/prompts-settings.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createContextViewStore } from "./store.ts";

export const name = "context";
export const inject = ["host", "sessions", "projects", "models", "settings", "native", "slots", "i18n"];

export const Config = z.strictObject({});

/** Wires context usage notifications, inspector modal, prompt editor, and chat automation settings. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const sessions = ctx.sessions;
  const projects = ctx.projects;
  const models = ctx.models;
  const settings = ctx.settings;
  const native = ctx.native;
  ctx.i18n.register("zh-CN", zhCN);
  ctx.i18n.register("en-US", enUS);

  const store = createContextViewStore();
  let disposed = false;
  let promptSeq = 0;
  const inspectionSeqBySession = new Map<SessionId, number>();
  const usageSeq = new Map<SessionId, number>();
  const scheduled = new Map<SessionId, ReturnType<typeof setTimeout>>();
  const cancelScheduled = (sessionId: SessionId) => {
    const timer = scheduled.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    scheduled.delete(sessionId);
  };
  const visibleSeq = (sessionId: SessionId) => {
    const panes = sessions.panesSource.getSnapshot();
    const view = [panes.primary.view, panes.secondary?.view, panes.aside?.view].find(
      (entry) => entry?.sessionId === sessionId,
    );
    return view?.status === "ready" ? view.seq : undefined;
  };
  ctx.effect(() => () => {
    disposed = true;
    inspectionSeqBySession.clear();
    usageSeq.clear();
    for (const timer of scheduled.values()) clearTimeout(timer);
    scheduled.clear();
  });

  const fetchInspection = async (sessionId: SessionId): Promise<void> => {
    if (disposed || host.connection.getSnapshot().state !== "connected") return;
    cancelScheduled(sessionId);
    const revision = visibleSeq(sessionId);
    const seq = (inspectionSeqBySession.get(sessionId) ?? 0) + 1;
    inspectionSeqBySession.set(sessionId, seq);
    store.actions.setLoadingInspection(sessionId, true);
    try {
      const inspection = await host.request("session/inspectContext", { sessionId });
      if (disposed || inspectionSeqBySession.get(sessionId) !== seq) return;
      if (revision !== undefined && revision === visibleSeq(sessionId)) usageSeq.set(sessionId, revision);
      store.actions.setInspection(sessionId, inspection);
    } catch (error) {
      if (!disposed && inspectionSeqBySession.get(sessionId) === seq) {
        store.actions.setLoadingInspection(sessionId, false);
      }
      throw error;
    }
  };

  const runCompact = async (sessionId: SessionId, instructions?: string): Promise<void> => {
    store.actions.setCompacting(sessionId, true);
    try {
      await host.request("session/compact", {
        sessionId,
        ...(instructions === undefined ? {} : { instructions }),
      });
      if (!disposed) await fetchInspection(sessionId).catch(() => {});
    } finally {
      if (!disposed) store.actions.setCompacting(sessionId, false);
    }
  };

  const refreshPrompt = async (sessionId: SessionId): Promise<void> => {
    await host.request("session/refreshPrompt", { sessionId });
    if (!disposed) await fetchInspection(sessionId).catch(() => {});
  };

  const reloadPrompts = async (projectId?: ProjectId | null): Promise<void> => {
    if (disposed || host.connection.getSnapshot().state !== "connected") return;
    const seq = ++promptSeq;
    try {
      const data = await host.request("prompt/list", projectId === undefined ? {} : { projectId });
      if (disposed || seq !== promptSeq) return;
      store.actions.setPromptData(data);
    } catch {
      // Retries when reopened or reconnected.
    }
  };

  const visibleSessionIds = (): SessionId[] => {
    const panes = sessions.panesSource.getSnapshot();
    const ids: SessionId[] = [];
    if (panes.primary.target?.kind === "session") ids.push(panes.primary.target.sessionId);
    const sec = panes.secondary?.target;
    if (sec?.kind === "session" && !ids.includes(sec.sessionId)) ids.push(sec.sessionId);
    const aside = panes.aside?.target;
    if (aside?.kind === "session" && !ids.includes(aside.sessionId)) ids.push(aside.sessionId);
    return ids;
  };

  // Context inspection also constructs the model input. Keep it off the path to
  // the first history page, coalesce short visits, and reuse unchanged usage.
  const scheduleUsage = (sessionId: SessionId) => {
    if (scheduled.has(sessionId)) return;
    scheduled.set(
      sessionId,
      setTimeout(() => {
        scheduled.delete(sessionId);
        const revision = visibleSeq(sessionId);
        if (disposed || revision === undefined || usageSeq.get(sessionId) === revision) return;
        void fetchInspection(sessionId).catch(() => {});
      }, 600),
    );
  };

  host.onNotification("session/contextUsage", ({ sessionId, usage }) => {
    cancelScheduled(sessionId);
    const revision = visibleSeq(sessionId);
    if (revision !== undefined) usageSeq.set(sessionId, revision);
    store.actions.setUsage(sessionId, usage);
  });

  host.onNotification("prompt/updated", () => {
    usageSeq.clear();
    for (const sid of visibleSessionIds()) {
      void fetchInspection(sid).catch(() => {});
    }
  });

  // Track active project ID for the project-layer prompt editor.
  const resolveActiveProject = (): ProjectId | null => {
    const current = sessions.currentSource.getSnapshot().current;
    if (current === null) return null;
    if (current.kind === "new") return current.projectId;
    return sessions.list().find((s) => s.id === current.sessionId)?.projectId ?? null;
  };
  const activeProjectStore = createStore<ProjectId | null>(resolveActiveProject());
  const syncActiveProject = (): void => {
    const next = resolveActiveProject();
    if (activeProjectStore.getSnapshot() !== next) activeProjectStore.set(next);
  };
  let prevVisibleIds = new Set<SessionId>();
  let previousActive = sessions.current;
  ctx.effect(() =>
    sessions.panesSource.subscribe(() => {
      syncActiveProject();
      const nextIds = visibleSessionIds();
      for (const sid of prevVisibleIds) if (!nextIds.includes(sid)) cancelScheduled(sid);
      for (const sid of nextIds) if (!prevVisibleIds.has(sid) && visibleSeq(sid) !== undefined) scheduleUsage(sid);
      prevVisibleIds = new Set(nextIds.filter((sid) => visibleSeq(sid) !== undefined));
      const current = sessions.currentSource.getSnapshot().current;
      if (current === previousActive) return;
      previousActive = current;
      if (current?.kind === "session") {
        if (store.getSnapshot().inspectorOpen) {
          store.actions.openInspector(current.sessionId);
          void fetchInspection(current.sessionId).catch(() => {});
        }
      } else if (store.getSnapshot().inspectorOpen) {
        store.actions.closeInspector();
      }
    }),
  );
  ctx.effect(() => sessions.listSource.subscribe(syncActiveProject));
  ctx.effect(() =>
    watchRemoved(
      sessions.listSource,
      () => sessions.list().map((s) => s.id),
      (id) => {
        inspectionSeqBySession.set(id, (inspectionSeqBySession.get(id) ?? 0) + 1);
        cancelScheduled(id);
        usageSeq.delete(id);
        store.actions.dropSession(id);
      },
    ),
  );

  host.onConnected(() => {
    usageSeq.clear();
    for (const sid of visibleSessionIds()) scheduleUsage(sid);
    void reloadPrompts(resolveActiveProject());
  });

  // 1. Micro context progress ring in `composer.controls`.
  ctx.slots.register(
    {
      name: "composer.controls",
      id: "context-ring",
      order: 90,
      store,
      inject: (): ContextRingInjected => ({
        sources: { connection: host.connection, sessions: sessions.listSource },
        onFetchUsage: fetchInspection,
        onOpenInspector: (sessionId) => {
          store.actions.openInspector(sessionId);
          void fetchInspection(sessionId).catch(() => {});
        },
        onCompact: (sessionId) => runCompact(sessionId),
        onRefreshPrompt: refreshPrompt,
      }),
    },
    ContextRing,
  );

  // 2. Full Context Inspector modal in `shell.overlay`.
  ctx.slots.register(
    {
      name: "shell.overlay",
      id: "context-inspector",
      order: 20,
      store,
      inject: (): ContextInspectorInjected => ({
        sources: { connection: host.connection, sessions: sessions.listSource, locale: ctx.i18n.locale },
        onClose: () => store.actions.closeInspector(),
        onRefresh: fetchInspection,
        onCompact: runCompact,
        onRefreshPrompt: refreshPrompt,
        onRevealPath: (filePath) => native.shell.showItemInFolder(filePath),
      }),
    },
    ContextInspectorModal,
  );

  // 3. 3-layer Prompts & Rules settings page in `settings.page`.
  let promptsDirty = false;
  ctx.effect(() =>
    settings.registerPageGuard("prompts", {
      isDirty: () => promptsDirty,
      discard: () => {
        promptsDirty = false;
      },
    }),
  );
  ctx.slots.register(
    {
      name: "settings.page",
      key: "prompts",
      order: 28,
      meta: { title: "context.prompts.title", icon: "FileText", keywords: "context.prompts.keywords" },
      store,
      inject: (): PromptsSettingsInjected => ({
        sources: {
          connection: host.connection,
          activeProjectId: activeProjectStore,
          projects: projects.listSource,
        },
        onDirtyChange: (dirty) => {
          promptsDirty = dirty;
        },
        onReload: reloadPrompts,
        onDiscoverRules: async (projectPath) => {
          const res = await host.request("prompt/discoverRules", { projectPath });
          return res.files;
        },
        onRevealPath: (filePath) => native.shell.showItemInFolder(filePath),
        onSave: async (input) => {
          await host.request("prompt/set", input);
          await reloadPrompts(input.projectId);
        },
        onReset: async (input) => {
          await host.request("prompt/reset", input);
          await reloadPrompts(input.projectId);
        },
        onSetActivePreset: async (presetName, projectId) => {
          await host.request("prompt/setActivePreset", {
            presetName,
            ...(projectId === undefined ? {} : { projectId }),
          });
          await reloadPrompts(projectId);
        },
      }),
    },
    PromptsSettingsPage,
  );

  // 4. Auto-title, compaction & auxiliary models section inside Chat settings (`settings.chat.section`).
  ctx.slots.register(
    {
      name: "settings.chat.section",
      id: "context-and-aux-models",
      order: 30,
      inject: (): ChatAuxSettingsInjected => ({
        sources: {
          connection: host.connection,
          providers: models.providersSource,
          autoTitle: settings.source("sessions.autoTitle"),
          titleModel: settings.source("sessions.titleModel"),
          titleReasoning: settings.source("sessions.titleReasoning"),
          compactionEnabled: settings.source("sessions.compactionEnabled"),
          compactionThreshold: settings.source("sessions.compactionThreshold"),
          compactionModel: settings.source("sessions.compactionModel"),
          compactionReasoning: settings.source("sessions.compactionReasoning"),
          cacheWarmingEnabled: settings.source("sessions.cacheWarmingEnabled"),
        },
        onSetAutoTitle: (enabled) => settings.set("sessions.autoTitle", enabled),
        onSetTitleModel: (modelId) => settings.set("sessions.titleModel", modelId),
        onSetTitleReasoning: (reasoning) => settings.set("sessions.titleReasoning", reasoning),
        onSetCompactionEnabled: (enabled) => settings.set("sessions.compactionEnabled", enabled),
        onSetCompactionThreshold: (threshold) => settings.set("sessions.compactionThreshold", threshold),
        onSetCompactionModel: (modelId) => settings.set("sessions.compactionModel", modelId),
        onSetCompactionReasoning: (reasoning) => settings.set("sessions.compactionReasoning", reasoning),
        onSetCacheWarmingEnabled: (enabled) => settings.set("sessions.cacheWarmingEnabled", enabled),
      }),
    },
    ChatAuxSettingsSection,
  );
}
