// Desktop plugin `permissions`: 5-mode selector with risk confirmation, bottom-docked approval/clarification bar,
// Plan review card in the conversation stream, and permissions & Guardian settings page.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { SessionId } from "@sokami/contracts";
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
import type { PermissionMode } from "@sokami/host-permissions/protocol";
import type {} from "@sokami/host-sessions/protocol";
import { createStore, watchRemoved } from "@sokami/store";
import { z } from "zod";
import { ModeSelector, type ModeSelectorInjected } from "./components/mode-selector.tsx";
import { type PermissionsSettingsInjected, PermissionsSettingsPage } from "./components/permissions-settings.tsx";
import { PlanCard, type PlanCardInjected } from "./components/plan-card.tsx";
import { PromptBar, type PromptBarInjected } from "./components/prompt-bar.tsx";
import { RiskOverlay } from "./components/risk-confirm-dialog.tsx";
import { StartAttention } from "./components/start-attention.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createPermissionsStore, draftScopeKey, type PermissionsStore } from "./store.ts";

class PermissionModesService extends Service {
  readonly source: PermissionsStore;
  readonly pick: (sessionId: SessionId, mode: PermissionMode) => Promise<void>;
  constructor(ctx: Context, source: PermissionsStore, pick: PermissionModesService["pick"]) {
    super(ctx, "permissionModes");
    this.source = source;
    this.pick = pick;
  }
}
declare module "@deepseek-ai/cordis" {
  interface Context {
    permissionModes: PermissionModesService;
  }
}

export const name = "permissions";
export const inject = ["host", "sessions", "projects", "models", "settings", "slots", "i18n"];

export const Config = z.strictObject({});

/** Mirrors Host permission state and registers the 4 permission UI surfaces into Sokami slots. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const sessions = ctx.sessions;
  const projects = ctx.projects;
  const models = ctx.models;
  const settings = ctx.settings;
  ctx.i18n.register("zh-CN", zhCN);
  ctx.i18n.register("en-US", enUS);

  const store = createPermissionsStore();
  let seq = 0;
  const modeReqSeq = new Map<SessionId | undefined, number>();
  const loadSessionMode = async (sessionId?: SessionId): Promise<void> => {
    if (host.connection.getSnapshot().state !== "connected") return;
    const id = ++seq;
    modeReqSeq.set(sessionId, id);
    store.actions.setMode(sessionId, undefined);
    try {
      const res = await host.request("permission/getMode", sessionId === undefined ? {} : { sessionId });
      if (modeReqSeq.get(sessionId) === id) store.actions.setMode(sessionId, res);
    } catch {
      if (modeReqSeq.get(sessionId) === id) store.actions.setMode(sessionId, null);
    }
  };

  const setMode = async (mode: PermissionMode, sessionId?: SessionId) => {
    const id = ++seq;
    modeReqSeq.set(sessionId, id);
    try {
      const res = await host.request("permission/setMode", { mode, ...(sessionId === undefined ? {} : { sessionId }) });
      if (modeReqSeq.get(sessionId) === id) store.actions.setMode(sessionId, res);
    } catch (error) {
      if (modeReqSeq.get(sessionId) === id) void loadSessionMode(sessionId);
      throw error;
    }
  };

  const withConsent = async (mode: PermissionMode, apply: () => Promise<void>): Promise<void> => {
    if ((mode === "auto_review" || mode === "full_access") && !store.getSnapshot().acknowledgedHighRiskModes[mode]) {
      const confirmed = await new Promise<boolean>((resolve) => {
        store.getSnapshot().confirm?.finish(false);
        const finish = (ok: boolean) => {
          if (store.getSnapshot().confirm?.finish !== finish) return;
          store.actions.setConfirm(null);
          resolve(ok);
        };
        store.actions.setConfirm({ mode, finish });
      });
      if (!confirmed) return;
      await apply();
      store.actions.acknowledgeRisk(mode);
      return;
    }
    await apply();
  };
  ctx.effect(() => () => store.getSnapshot().confirm?.finish(false));
  ctx.slots.register({ name: "shell.overlay", id: "permission-risk", store }, RiskOverlay);

  const pick = async (sessionId: SessionId, mode: PermissionMode): Promise<void> => {
    const current = store.getSnapshot().modes[sessionId];
    if (!current?.allowedModes.includes(mode) || current.mode === mode) return;
    await withConsent(mode, async () => {
      if (sessions.list().find((s) => s.id === sessionId)?.executor != null) return;
      if (!store.getSnapshot().modes[sessionId]?.allowedModes.includes(mode))
        throw new Error(ctx.i18n.t("permissions.mode.switchFailed"));
      await setMode(mode, sessionId);
    });
  };
  new PermissionModesService(ctx, store, pick);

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

  let pendingSeq = 0;
  let pendingChanges = 0;
  let rulesSeq = 0;
  const loadPending = async (): Promise<void> => {
    const id = ++pendingSeq;
    const changes = pendingChanges;
    try {
      const pending = await host.request("approval/listPending", {});
      if (id !== pendingSeq) return;
      if (pendingChanges !== changes) return loadPending();
      store.actions.setPending(pending);
      store.actions.setFailure("pendingFailed", false);
    } catch {
      if (id === pendingSeq) store.actions.setFailure("pendingFailed", true);
    }
  };
  const loadRules = async (): Promise<void> => {
    const id = ++rulesSeq;
    try {
      const res = await host.request("permission/listRules", {});
      if (id !== rulesSeq) return;
      store.actions.setRules(res.rules);
      store.actions.setFailure("rulesFailed", false);
    } catch {
      if (id === rulesSeq) store.actions.setFailure("rulesFailed", true);
    }
  };
  host.onConnected(() => {
    void loadSessionMode();
    void loadPending();
    void loadRules();
    for (const sid of visibleSessionIds()) void loadSessionMode(sid);
  });
  ctx.effect(() =>
    host.connection.subscribe(() => {
      if (host.connection.getSnapshot().state !== "connected") {
        pendingSeq++;
        rulesSeq++;
        modeReqSeq.clear();
        store.getSnapshot().confirm?.finish(false);
        store.actions.resetConnection();
      }
    }),
  );

  host.onNotification("permission/modeChanged", ({ sessionId }) => {
    if (sessionId === null) {
      void loadSessionMode();
      for (const sid of visibleSessionIds()) void loadSessionMode(sid);
    } else if (visibleSessionIds().includes(sessionId)) void loadSessionMode(sessionId);
    else {
      modeReqSeq.delete(sessionId);
      store.actions.setMode(sessionId, undefined);
    }
  });
  host.onNotification("approval/requested", ({ approval }) => {
    pendingChanges++;
    store.actions.addApproval(approval);
  });
  host.onNotification("approval/resolved", ({ approvalId }) => {
    pendingChanges++;
    store.actions.removeApproval(approvalId);
  });
  host.onNotification("clarification/requested", ({ clarification }) => {
    pendingChanges++;
    store.actions.addClarification(clarification);
  });
  host.onNotification("clarification/resolved", ({ clarificationId }) => {
    pendingChanges++;
    store.actions.removeClarification(clarificationId);
  });
  host.onNotification("plan/proposed", ({ plan }) => {
    pendingChanges++;
    store.actions.addPlan(plan);
  });
  host.onNotification("plan/resolved", ({ planId }) => {
    pendingChanges++;
    store.actions.removePlan(planId);
  });

  // Track known sessions so deleted sessions drop cached state.
  // Per-scope draft modes (`newSessionModes[scopeKey]`) are ONLY applied via the race-free `composer.registerBeforeFirstTurn`
  // handshake when the user sends from a New Session draft — so subagents, forked sessions, and external sessions
  // never accidentally steal a draft mode, and `permission/setMode` always settles BEFORE `turn/start`!
  const pendingDraftApplies = new Map<SessionId, Promise<void>>();

  const applyDraftModeForScope = (sessionId: SessionId, scopeKey: string): Promise<void> => {
    const inflight = pendingDraftApplies.get(sessionId);
    if (inflight !== undefined) return inflight;
    const draftMode = store.getSnapshot().newSessionModes[scopeKey];
    if (draftMode === undefined) {
      return loadSessionMode(sessionId);
    }
    const task = setMode(draftMode, sessionId)
      .then(() => {
        if (store.getSnapshot().newSessionModes[scopeKey] === draftMode)
          store.actions.setNewSessionMode(scopeKey, null);
      })
      .finally(() => {
        pendingDraftApplies.delete(sessionId);
      });
    pendingDraftApplies.set(sessionId, task);
    return task;
  };

  ctx.plugin({
    name: "permissions-composer",
    inject: ["composer"],
    apply(inner: Context) {
      const unregister = inner.composer.registerBeforeFirstTurn(({ target, sessionId }) =>
        applyDraftModeForScope(sessionId, draftScopeKey(target.projectId)),
      );
      inner.effect(() => unregister);
    },
  });

  ctx.effect(() =>
    watchRemoved(
      sessions.listSource,
      () => sessions.list().map((s) => s.id),
      (id) => {
        store.actions.dropSession(id);
        pendingDraftApplies.delete(id);
        modeReqSeq.delete(id);
      },
    ),
  );

  // Fetch per-session mode whenever any Split View pane opens a session (skipping while `beforeFirstTurn` applies a draft mode).
  let prevVisibleIds = new Set<SessionId>(visibleSessionIds());
  ctx.effect(() =>
    sessions.panesSource.subscribe(() => {
      const nextIds = visibleSessionIds();
      for (const sid of nextIds) {
        if (!prevVisibleIds.has(sid) && !pendingDraftApplies.has(sid)) {
          void loadSessionMode(sid);
        }
      }
      prevVisibleIds = new Set(nextIds);
    }),
  );

  // 1. 5-mode selector in `composer.controls` (order 30: after model/protocol/reasoning controls).
  ctx.slots.register(
    {
      name: "composer.controls",
      id: "permission-mode",
      order: 30,
      store,
      inject: (): ModeSelectorInjected => ({
        sources: { connection: host.connection, sessions: sessions.listSource },
        onSelectSessionMode: (mode, sessionId) => pick(sessionId, mode),
        onSelectNewSessionMode: (scopeKey, mode) =>
          withConsent(mode, async () => {
            store.actions.setNewSessionMode(scopeKey, mode);
          }),
        onRetryMode: loadSessionMode,
      }),
    },
    ModeSelector,
  );

  ctx.slots.register(
    {
      name: "conversation.new.attention",
      id: "pending-review",
      order: 10,
      store,
    },
    StartAttention,
  );

  // 2. Bottom-docked Approval & Clarification bar in `composer.notice`.
  ctx.slots.register(
    {
      name: "composer.notice",
      id: "permission-prompt",
      order: 10,
      store,
      inject: (): PromptBarInjected => ({
        sources: { connection: host.connection },
        onRetryPending: loadPending,
        onRespondApproval: async ({ approvalId, decision, choiceId, reason }) => {
          await host.request("approval/respond", {
            approvalId,
            decision,
            ...(choiceId === undefined ? {} : { choiceId }),
            ...(reason === undefined ? {} : { reason }),
          });
          if (decision === "allow_always" && choiceId === undefined) {
            void loadRules();
          }
        },
        onRespondClarification: async ({ clarificationId, answers, skippedAll }) => {
          await host.request("clarification/respond", {
            clarificationId,
            answers,
            ...(skippedAll === undefined ? {} : { skippedAll }),
          });
        },
      }),
    },
    PromptBar,
  );

  const openExternalStore = createStore<((url: string) => void) | undefined>(undefined);
  ctx.plugin({
    name: "permissions-native",
    inject: ["native"],
    apply(inner: Context) {
      openExternalStore.set((url: string) => {
        void inner.native.shell.openExternal(url).catch(() => {});
      });
      inner.effect(() => () => {
        openExternalStore.set(undefined);
      });
    },
  });

  // 3. Plan review card in `conversation.item` (`key: "planProposal"`).
  ctx.slots.register(
    {
      name: "conversation.item",
      key: "planProposal",
      store,
      inject: (): PlanCardInjected => ({
        sources: { connection: host.connection, openExternal: openExternalStore },
        onRespondPlan: async ({ planId, decision, feedback, nextMode }) => {
          const submit = async () => {
            await host.request("plan/respond", {
              planId,
              decision,
              ...(feedback === undefined ? {} : { feedback }),
              ...(nextMode === undefined ? {} : { nextMode }),
            });
          };
          if (nextMode !== undefined) await withConsent(nextMode, submit);
          else await submit();
        },
      }),
    },
    PlanCard,
  );

  // 4. Permissions & Guardian settings page in `settings.page`.
  const guardianModelSource = settings.source("permissions.guardianModel");
  const guardianReasoningSource = settings.source("permissions.guardianReasoning");
  const guardianTimeoutSource = settings.source("permissions.guardianTimeoutMs");
  const fullAccessConfirmSource = settings.source("permissions.fullAccessDangerConfirm");
  const sandboxModeSource = settings.source("sandbox.mode");
  const sandboxProxySource = settings.source("sandbox.networkProxyEnabled");
  const readSandboxStatus = () => host.request("sandbox/status", {});

  ctx.slots.register(
    {
      name: "settings.page",
      key: "permissions",
      order: 25,
      meta: { title: "permissions.settings.title", icon: "Shield", keywords: "permissions.settings.keywords" },
      store,
      inject: (): PermissionsSettingsInjected => ({
        sources: {
          connection: host.connection,
          providers: models.providersSource,
          projects: projects.listSource,
          guardianModel: guardianModelSource,
          guardianReasoning: guardianReasoningSource,
          guardianTimeoutMs: guardianTimeoutSource,
          fullAccessDangerConfirm: fullAccessConfirmSource,
          sandboxMode: sandboxModeSource,
          sandboxProxy: sandboxProxySource,
        },
        readSandboxStatus,
        onSetDefaultMode: (mode) => withConsent(mode, () => setMode(mode)),
        onRetryMode: () => loadSessionMode(),
        onRetryRules: loadRules,
        onSetGuardianModel: async (modelId) => {
          await settings.set("permissions.guardianModel", modelId);
        },
        onSetGuardianReasoning: async (reasoning) => {
          await settings.set("permissions.guardianReasoning", reasoning);
        },
        onSetGuardianTimeoutMs: async (ms) => {
          await settings.set("permissions.guardianTimeoutMs", ms);
        },
        onSetFullAccessDangerConfirm: async (enabled) => {
          await settings.set("permissions.fullAccessDangerConfirm", enabled);
        },
        onAddRule: async ({ scope, projectId, toolName, pattern, decision }) => {
          const { rule } = await host.request("permission/addRule", {
            scope,
            ...(projectId !== undefined && projectId !== null ? { projectId } : {}),
            toolName,
            pattern,
            decision,
          });
          store.actions.addRule(rule);
          void loadRules();
        },
        onRemoveRule: async (ruleId) => {
          await host.request("permission/removeRule", { ruleId });
          store.actions.removeRule(ruleId);
          void loadRules();
        },
      }),
    },
    PermissionsSettingsPage,
  );
}
