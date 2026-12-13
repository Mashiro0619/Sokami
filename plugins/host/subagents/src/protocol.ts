// The Host `subagents` plugin contract: async subagent summaries, settings, RPCs, and notifications.
// Types and constants only — browser-safe for Desktop GUI `import type`.

import type { ModelId, ProjectId, SessionId, TurnId } from "@sokami/contracts";
import type { ModelProtocol, ReasoningLevel } from "@sokami/host-models/protocol";
import type {
  ExecutionStopReceipt,
  InterruptReason,
  SessionSummary,
  SessionWorktreeInfo,
} from "@sokami/host-sessions/protocol";

export type SubagentStatus = "running" | "awaiting_approval" | "completed" | "failed" | "interrupted";

export interface SubagentInfo {
  readonly sessionId: SessionId;
  readonly parentSessionId: SessionId;
  readonly role: string;
  readonly title: string;
  readonly status: SubagentStatus;
  readonly interruptReason?: InterruptReason;
  readonly errorMessage?: string;
  readonly modelId: ModelId;
  readonly modelName: string;
  readonly reasoning: ReasoningLevel;
  readonly delegationDepth: number;
  readonly worktree?: SessionWorktreeInfo;
  readonly pendingApprovalCount: number;
  readonly startedAt: number;
  readonly lastActivityAt: number;
  readonly lastReplyPreview?: string;
  readonly replyTurnId?: TurnId;
  readonly deliveryFailure?: string;
}

export const SubagentSettingsKey = {
  maxDepth: "subagents.maxDepth",
  maxConcurrent: "subagents.maxConcurrent",
  defaultModel: "subagents.defaultModel",
} as const;
export type SubagentSettingsKey = (typeof SubagentSettingsKey)[keyof typeof SubagentSettingsKey];

export const SubagentErrorCode = {
  notFound: "subagents.not_found",
  stopUnconfirmed: "subagents.stop_unconfirmed",
  maxDepthReached: "subagents.max_depth_reached",
  maxConcurrentReached: "subagents.max_concurrent_reached",
  invalidParent: "subagents.invalid_parent",
  worktreeUnavailable: "subagents.worktree_unavailable",
} as const;
export type SubagentErrorCode = (typeof SubagentErrorCode)[keyof typeof SubagentErrorCode];

declare module "@sokami/contracts" {
  interface SettingValues {
    "subagents.maxDepth": number;
    "subagents.maxConcurrent": number;
    "subagents.defaultModel": ModelId | null;
  }

  interface Methods {
    "subagents/list": {
      params: { parentSessionId?: SessionId };
      result: { subagents: SubagentInfo[] };
    };
    "subagents/retryDelivery": { params: { sessionId: SessionId }; result: { count: number } };
    "subagents/stop": {
      params: { sessionId: SessionId };
      result: Record<string, never>;
    };
    "subagents/stopAll": {
      params: { parentSessionId: SessionId };
      result: ExecutionStopReceipt;
    };
    "subagents/createWorktreeSession": {
      params: {
        projectId: ProjectId;
        modelId: ModelId;
        protocol?: ModelProtocol | null;
        reasoning: ReasoningLevel;
        baseRef?: string;
        slug?: string;
      };
      result: { session: SessionSummary };
    };
  }

  interface Notifications {
    "subagents/updated": { parentSessionId: SessionId };
  }
}
