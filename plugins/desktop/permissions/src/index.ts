// Desktop plugin `permissions`: 5-mode selector with risk confirmation, bottom-docked approval/clarification bar,
// Plan review card in the conversation stream, and permissions & Guardian settings page.

import type { Context } from "@deepseek-ai/cordis";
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
import type {} from "@sokami/desktop-slots";
import type {} from "@sokami/host-permissions/protocol";
import type {} from "@sokami/host-sessions/protocol";
import { createStore, watchRemoved } from "@sokami/store";
import { z } from "zod";
import { ModeSelector, type ModeSelectorInjected } from "./components/mode-selector.tsx";
import { type PermissionsSettingsInjected, PermissionsSettingsPage } from "./components/permissions-settings.tsx";
import { PlanCard, type PlanCardInjected } from "./components/plan-card.tsx";
import { PromptBar, type PromptBarInjected } from "./components/prompt-bar.tsx";
import { StartAttention } from "./components/start-attention.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createPermissionsStore, draftScopeKey } from "./store.ts";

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
  let syncGen = 0;
  const modeReqSeq = new Map<SessionId, number>();

  const loadSessionMode = async (sessionId: SessionId): Promise<void> => {
    if (host.connection.getSnapshot().state !== "connected") return;
    const seq = (modeReqSeq.get(sessionId) ?? 0) + 1;
    modeReqSeq.set(sessionId, seq);
    try {
      const res = await host.request("permission/getMode", { sessionId });
      if (modeReqSeq.get(sessionId) !== seq) return;
      store.actions.setDefaultMode(res.defaultMode);
      store.actions.setSessionMode(sessionId, res.mode);
      store.actions.setSessionCeiling(sessionId, res.ceiling);
    } catch {
      // Ignored on disconnect/stale session.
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

  const syncAll = async (): Promise<void> => {
    const gen = ++syncGen;
    try {
      const [modeRes, pendingRes, rulesRes] = await Promise.all([
        host.request("permission/getMode", {}),
        host.request("approval/listPending", {}),
        host.request("permission/listRules", {}),
      ]);
      if (gen !== syncGen) return;
      store.actions.setDefaultMode(modeRes.defaultMode);
      store.actions.setPending(pendingRes);
      store.actions.setRules(rulesRes.rules);
      await Promise.all(visibleSessionIds().map((sid) => loadSessionMode(sid)));
    } catch {
      // Will retry on next reconnect.
    }
  };

  host.onConnected(() => void syncAll());
  // Clear stale pending interactive prompts immediately when disconnected.
  ctx.effect(() =>
    host.connection.subscribe(() => {
      if (host.connection.getSnapshot().state !== "connected") {
        syncGen += 1;
        store.actions.clearPending();
      }
    }),
  );

  host.onNotification("permission/modeChanged", ({ sessionId, mode, ceiling }) => {
    if (sessionId === null) store.actions.setDefaultMode(mode);
    else {
      modeReqSeq.set(sessionId, (modeReqSeq.get(sessionId) ?? 0) + 1);
      store.actions.setSessionMode(sessionId, mode);
      store.actions.setSessionCeiling(sessionId, ceiling);
    }
  });
  host.onNotification("approval/requested", ({ approval }) => store.actions.addApproval(approval));
  host.onNotification("approval/resolved", ({ approvalId }) => store.actions.removeApproval(approvalId));
  host.onNotification("clarification/requested", ({ clarification }) => store.actions.addClarification(clarification));
  host.onNotification("clarification/resolved", ({ clarificationId }) =>
    store.actions.removeClarification(clarificationId),
  );
  host.onNotification("plan/proposed", ({ plan }) => store.actions.addPlan(plan));
  host.onNotification("plan/resolved", ({ planId }) => store.actions.removePlan(planId));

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
    store.actions.setNewSessionMode(scopeKey, null);
    store.actions.setSessionMode(sessionId, draftMode);
    modeReqSeq.set(sessionId, (modeReqSeq.get(sessionId) ?? 0) + 1);
    const task = host
      .request("permission/setMode", { sessionId, mode: draftMode })
      .then((res) => {
        store.actions.setSessionMode(sessionId, res.mode);
      })
      .catch((error: unknown) => {
        store.actions.setNewSessionMode(scopeKey, draftMode);
        void loadSessionMode(sessionId);
        throw error;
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
        onSelectSessionMode: async (mode, sessionId) => {
          const seq = (modeReqSeq.get(sessionId) ?? 0) + 1;
          modeReqSeq.set(sessionId, seq);
          const res = await host.request("permission/setMode", { mode, sessionId });
          if (modeReqSeq.get(sessionId) === seq) {
            store.actions.setSessionMode(sessionId, res.mode);
          }
        },
        onSelectNewSessionMode: (scopeKey, mode) => {
          store.actions.setNewSessionMode(scopeKey, mode);
        },
        onAcknowledgeRisk: (mode) => store.actions.acknowledgeRisk(mode),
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
        onRespondApproval: async ({ approvalId, decision, choiceId, reason }) => {
          await host.request("approval/respond", {
            approvalId,
            decision,
            ...(choiceId === undefined ? {} : { choiceId }),
            ...(reason === undefined ? {} : { reason }),
          });
          if (decision === "allow_always" && choiceId === undefined) {
            const rulesRes = await host.request("permission/listRules", {}).catch(() => null);
            if (rulesRes !== null) store.actions.setRules(rulesRes.rules);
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
          await host.request("plan/respond", {
            planId,
            decision,
            ...(feedback === undefined ? {} : { feedback }),
            ...(nextMode === undefined ? {} : { nextMode }),
          });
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
        },
        onSetDefaultMode: async (mode) => {
          const res = await host.request("permission/setMode", { mode });
          store.actions.setDefaultMode(res.mode);
        },
        onAcknowledgeRisk: (mode) => store.actions.acknowledgeRisk(mode),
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
        },
        onRemoveRule: async (ruleId) => {
          await host.request("permission/removeRule", { ruleId });
          store.actions.removeRule(ruleId);
        },
      }),
    },
    PermissionsSettingsPage,
  );
}
