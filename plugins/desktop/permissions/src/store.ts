// Reactive desktop view store for permission modes, pending approvals/clarifications/plans, and rules.

import type { ApprovalId, ClarificationId, PermissionRuleId, ProjectId, SessionId } from "@sokami/contracts";
import type {
  PendingApproval,
  PendingClarification,
  PendingPlan,
  PermissionMode,
  PermissionRule,
} from "@sokami/host-permissions/protocol";
import { defineStore } from "@sokami/store";

/** Stable draft scope key for per-project (and standalone `"global"`) New Session permission modes. */
export function draftScopeKey(projectId: ProjectId | null): string {
  return projectId ?? "global";
}

export interface PermissionsSnapshot {
  readonly defaultMode: PermissionMode;
  /** Local draft permission modes selected per New Session scope (`projectId` or `"global"`). */
  readonly newSessionModes: Readonly<Record<string, PermissionMode>>;
  readonly sessionModes: Readonly<Record<string, PermissionMode>>;
  readonly sessionCeilings: Readonly<Record<string, PermissionMode>>;
  readonly approvals: readonly PendingApproval[];
  readonly clarifications: readonly PendingClarification[];
  readonly plans: readonly PendingPlan[];
  readonly rules: readonly PermissionRule[];
  readonly acknowledgedHighRiskModes: Readonly<Record<string, boolean>>;
}

export function createPermissionsStore() {
  return defineStore({
    init: (): PermissionsSnapshot => ({
      defaultMode: "workspace_auto",
      newSessionModes: {},
      sessionModes: {},
      sessionCeilings: {},
      approvals: [],
      clarifications: [],
      plans: [],
      rules: [],
      acknowledgedHighRiskModes: {},
    }),
    actions: {
      setDefaultMode: (state, mode: PermissionMode) =>
        state.defaultMode === mode ? state : { ...state, defaultMode: mode },
      setNewSessionMode: (state, scopeKey: string, mode: PermissionMode | null) => {
        if (mode === null) {
          if (!(scopeKey in state.newSessionModes)) return state;
          const next = { ...state.newSessionModes };
          delete next[scopeKey];
          return { ...state, newSessionModes: next };
        }
        return state.newSessionModes[scopeKey] === mode
          ? state
          : { ...state, newSessionModes: { ...state.newSessionModes, [scopeKey]: mode } };
      },
      setSessionMode: (state, sessionId: SessionId, mode: PermissionMode) =>
        state.sessionModes[sessionId] === mode
          ? state
          : { ...state, sessionModes: { ...state.sessionModes, [sessionId]: mode } },
      setSessionCeiling: (state, sessionId: SessionId, ceiling: PermissionMode | undefined) => {
        if (ceiling === undefined) {
          if (!(sessionId in state.sessionCeilings)) return state;
          const next = { ...state.sessionCeilings };
          delete next[sessionId];
          return { ...state, sessionCeilings: next };
        }
        return state.sessionCeilings[sessionId] === ceiling
          ? state
          : { ...state, sessionCeilings: { ...state.sessionCeilings, [sessionId]: ceiling } };
      },
      setPending: (
        state,
        input: {
          approvals: PendingApproval[];
          clarifications: PendingClarification[];
          plans: PendingPlan[];
        },
      ) => ({
        ...state,
        approvals: input.approvals,
        clarifications: input.clarifications,
        plans: input.plans,
      }),
      clearPending: (state) =>
        state.approvals.length === 0 && state.clarifications.length === 0 && state.plans.length === 0
          ? state
          : { ...state, approvals: [], clarifications: [], plans: [] },
      addApproval: (state, approval: PendingApproval) =>
        state.approvals.some((a) => a.id === approval.id)
          ? state
          : { ...state, approvals: [...state.approvals, approval] },
      removeApproval: (state, approvalId: ApprovalId) => {
        const next = state.approvals.filter((a) => a.id !== approvalId);
        return next.length === state.approvals.length ? state : { ...state, approvals: next };
      },
      addClarification: (state, clarification: PendingClarification) =>
        state.clarifications.some((c) => c.id === clarification.id)
          ? state
          : { ...state, clarifications: [...state.clarifications, clarification] },
      removeClarification: (state, clarificationId: ClarificationId) => {
        const next = state.clarifications.filter((c) => c.id !== clarificationId);
        return next.length === state.clarifications.length ? state : { ...state, clarifications: next };
      },
      addPlan: (state, plan: PendingPlan) =>
        state.plans.some((p) => p.id === plan.id) ? state : { ...state, plans: [...state.plans, plan] },
      removePlan: (state, planId: ApprovalId) => {
        const next = state.plans.filter((p) => p.id !== planId);
        return next.length === state.plans.length ? state : { ...state, plans: next };
      },
      setRules: (state, rules: PermissionRule[]) => ({ ...state, rules }),
      addRule: (state, rule: PermissionRule) => ({
        ...state,
        rules: [rule, ...state.rules.filter((r) => r.id !== rule.id)],
      }),
      removeRule: (state, ruleId: PermissionRuleId) => {
        const next = state.rules.filter((r) => r.id !== ruleId);
        return next.length === state.rules.length ? state : { ...state, rules: next };
      },
      acknowledgeRisk: (state, mode: PermissionMode) =>
        state.acknowledgedHighRiskModes[mode]
          ? state
          : { ...state, acknowledgedHighRiskModes: { ...state.acknowledgedHighRiskModes, [mode]: true } },
      dropSession: (state, sessionId: SessionId) => {
        const nextModes = { ...state.sessionModes };
        delete nextModes[sessionId];
        const nextCeilings = { ...state.sessionCeilings };
        delete nextCeilings[sessionId];
        return {
          ...state,
          sessionModes: nextModes,
          sessionCeilings: nextCeilings,
          approvals: state.approvals.filter((a) => a.sessionId !== sessionId),
          clarifications: state.clarifications.filter((c) => c.sessionId !== sessionId),
          plans: state.plans.filter((p) => p.sessionId !== sessionId),
        };
      },
    },
  });
}

export type PermissionsStore = ReturnType<typeof createPermissionsStore>;
