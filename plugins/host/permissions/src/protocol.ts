// The Host `permissions` plugin contract: 5 modes, rules, approvals, clarifications, plans, RPCs and notifications.
// Types and constants only — zero Node-only globals so Desktop GUI can `import type` safely.

import type {
  ApprovalId,
  ClarificationId,
  ModelId,
  PermissionMode,
  PermissionRuleId,
  ProjectId,
  ResourceId,
  SessionId,
  TurnId,
} from "@sokami/contracts";
import type { ReasoningLevel } from "@sokami/host-models/protocol";

export { PermissionModes as PERMISSION_MODES } from "@sokami/contracts";
export type { PermissionMode };

/** Current effective mode and choices for this RPC origin. A missing session id denotes a new draft. */
export interface PermissionCapabilities {
  mode: PermissionMode;
  defaultMode: PermissionMode;
  ceiling?: PermissionMode;
  allowedModes: readonly PermissionMode[];
  /** Proposed execution mode after approving a plan, or null while execution is forbidden. */
  planMode: Exclude<PermissionMode, "plan"> | null;
}

export type PermissionRuleScope = "global" | "project";
export type PermissionRuleDecision = "allow" | "deny";
export type RiskLevel = "low" | "medium" | "high" | "critical";
export type UserAuthorizationLevel = "unknown" | "low" | "medium" | "high";

export type PermissionRulePattern =
  | { kind: "command_prefix"; tokens: string[] }
  | { kind: "path_prefix"; path: string; access: "read" | "write" | "any" }
  | { kind: "tool"; toolName: string }
  | { kind: "domain"; domain: string }
  | { kind: "mcp_server"; server: string; tool?: string };

export interface PermissionRule {
  id: PermissionRuleId;
  scope: PermissionRuleScope;
  projectId: ProjectId | null;
  toolName: string;
  pattern: PermissionRulePattern;
  decision: PermissionRuleDecision;
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Why Guardian escalated a review to manual approval (distinguishes policy denial from reviewer outage). */
export type GuardianFallbackReason = "policy_escalation" | "reviewer_unavailable";

/** Structured summary produced by the Guardian auto-reviewer in `auto_review` mode. */
export interface GuardianReviewSummary {
  riskLevel: RiskLevel;
  userAuthorization: UserAuthorizationLevel;
  outcome: "allow" | "deny";
  rationale: string;
  fallbackToManual?: boolean;
  fallbackReason?: GuardianFallbackReason;
}

/** One custom approval option forwarded verbatim from an external executor (e.g. an ACP agent). */
export interface ExternalApprovalChoice {
  id: string;
  label: string;
  kind: "allow" | "allow_always" | "reject";
}

/** A pending tool approval waiting for interactive user input. */
export interface PendingApproval {
  id: ApprovalId;
  sessionId: SessionId;
  turnId: TurnId;
  toolName: string;
  summary: string;
  command?: string;
  paths?: string[];
  domain?: string;
  mcpServer?: string;
  riskLevel: RiskLevel;
  dangerousReason?: string;
  reason: string;
  guardian?: GuardianReviewSummary;
  /** Safe narrow command prefix eligible for one-click "Always allow", if non-banned and cleanly parsed. */
  suggestedPrefix?: string[];
  /** Whether this approval can authorize matching requests for the rest of this session. */
  canAllowSession: boolean;
  canAlwaysAllow: boolean;
  /** Present when requested by an external TurnExecutor (e.g. an ACP agent) rather than Sokami's native loop. */
  externalAgentName?: string;
  /** Custom choices owned by the external executor; selecting one never mutates Sokami's internal rules table. */
  choices?: ExternalApprovalChoice[];
  createdAt: number;
}

export type ApprovalDecision = "allow_once" | "allow_session" | "allow_always" | "deny";

export interface ClarificationOption {
  value: string;
  label: string;
  description?: string;
}

export interface ClarificationQuestion {
  id: string;
  title: string;
  description?: string;
  multiple?: boolean;
  required?: boolean;
  allowCustom?: boolean;
  options?: ClarificationOption[];
}

export interface PendingClarification {
  id: ClarificationId;
  sessionId: SessionId;
  turnId: TurnId;
  questions: ClarificationQuestion[];
  createdAt: number;
}

export interface ClarificationAnswer {
  questionId: string;
  selected: string[];
  customText?: string;
  skipped?: boolean;
}

export type PlanDecision = "execute_keep_context" | "execute_clear_context" | "revise";

export interface PendingPlan {
  id: ApprovalId;
  sessionId: SessionId;
  turnId: TurnId;
  title: string;
  markdown: string;
  resourceId: ResourceId | null;
  createdAt: number;
}

/** `code` values of `SokamiError` thrown by `permissions`. */
export const PermissionErrorCode = {
  notFound: "permission.not_found",
  ruleNotFound: "permission.rule_not_found",
  bannedPrefix: "permission.banned_prefix",
  exceedsAncestorCeiling: "permission.exceeds_ancestor_ceiling",
  invalidPattern: "permission.invalid_pattern",
  invalidClarification: "permission.invalid_clarification",
} as const;
export type PermissionErrorCode = (typeof PermissionErrorCode)[keyof typeof PermissionErrorCode];

/** Settings keys owned by `@sokami/host-permissions`. */
export const PermissionSettingsKey = {
  defaultMode: "permissions.defaultMode",
  guardianModel: "permissions.guardianModel",
  guardianReasoning: "permissions.guardianReasoning",
  guardianTimeoutMs: "permissions.guardianTimeoutMs",
  fullAccessDangerConfirm: "permissions.fullAccessDangerConfirm",
} as const;
export type PermissionSettingsKey = (typeof PermissionSettingsKey)[keyof typeof PermissionSettingsKey];

declare module "@sokami/contracts" {
  interface SettingValues {
    "permissions.defaultMode": PermissionMode;
    "permissions.guardianModel": ModelId | null;
    "permissions.guardianReasoning": ReasoningLevel;
    "permissions.guardianTimeoutMs": number;
    "permissions.fullAccessDangerConfirm": boolean;
  }

  interface Methods {
    "permission/getMode": {
      params: { sessionId?: SessionId };
      result: PermissionCapabilities;
    };
    "permission/setMode": {
      params: { sessionId?: SessionId; mode: PermissionMode };
      result: PermissionCapabilities;
    };
    "permission/listRules": {
      params: { projectId?: ProjectId | null };
      result: { rules: PermissionRule[] };
    };
    "permission/addRule": {
      params: {
        scope: PermissionRuleScope;
        projectId?: ProjectId | null;
        toolName: string;
        pattern: PermissionRulePattern;
        decision: PermissionRuleDecision;
        note?: string | null;
      };
      result: { rule: PermissionRule };
    };
    "permission/removeRule": {
      params: { ruleId: PermissionRuleId };
      result: Record<string, never>;
    };
    "approval/listPending": {
      params: { sessionId?: SessionId };
      result: {
        approvals: PendingApproval[];
        clarifications: PendingClarification[];
        plans: PendingPlan[];
      };
    };
    "approval/respond": {
      params: {
        approvalId: ApprovalId;
        decision: ApprovalDecision;
        /** Required/honored when responding to a pending external executor approval carrying custom `choices`. */
        choiceId?: string;
        ruleScope?: PermissionRuleScope;
        customPrefix?: string[];
        reason?: string;
      };
      result: Record<string, never>;
    };
    "clarification/respond": {
      params: {
        clarificationId: ClarificationId;
        answers: ClarificationAnswer[];
        skippedAll?: boolean;
      };
      result: Record<string, never>;
    };
    "plan/respond": {
      params: {
        planId: ApprovalId;
        decision: PlanDecision;
        feedback?: string;
        nextMode?: Exclude<PermissionMode, "plan">;
      };
      result: Record<string, never>;
    };
  }

  interface Notifications {
    "permission/modeChanged": { sessionId: SessionId | null; mode: PermissionMode; ceiling?: PermissionMode };
    "approval/requested": { approval: PendingApproval };
    "approval/resolved": {
      approvalId: ApprovalId;
      sessionId: SessionId;
      decision: ApprovalDecision | "cancelled";
      choiceId?: string;
    };
    "clarification/requested": { clarification: PendingClarification };
    "clarification/resolved": { clarificationId: ClarificationId; sessionId: SessionId; cancelled?: boolean };
    "plan/proposed": { plan: PendingPlan };
    "plan/resolved": { planId: ApprovalId; sessionId: SessionId; decision: PlanDecision | "cancelled" };
  }
}
