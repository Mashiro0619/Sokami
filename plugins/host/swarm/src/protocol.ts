// Contract of `@sokami/host-swarm`: team roster, shared message board, task board, RPC methods & notifications.
// Pure types and constants only — browser-safe for Desktop/Web `import type`.

import type { ModelId, ProjectId, SessionId, SwarmId, SwarmMessageId, SwarmTaskId } from "@sokami/contracts";
import type { ReasoningLevel } from "@sokami/host-models/protocol";

export type SwarmStatus = "active" | "closed";
export type SwarmMemberRole = "coordinator" | "worker";
export type SwarmMemberState = "waiting" | "working" | "stopped" | "killed";
export type SwarmWorkspaceMode = "inherit" | "worktree";
export type SwarmWorkspaceInput = "inherit" | "share" | "branch" | "worktree";
export type SwarmSenderKind = "user" | "agent" | "system";
export type SwarmTaskStatus = "pending" | "in_progress" | "blocked" | "done" | "failed";

export interface SwarmTeam {
  readonly id: SwarmId;
  readonly rootSessionId: SessionId;
  readonly projectId: ProjectId | null;
  readonly title: string;
  readonly status: SwarmStatus;
  readonly stallThresholdMs: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SwarmMember {
  readonly swarmId: SwarmId;
  readonly name: string;
  readonly role: SwarmMemberRole;
  readonly sessionId: SessionId;
  readonly addedBy: string;
  readonly modelId: ModelId | null;
  readonly modelName: string;
  readonly reasoning: ReasoningLevel | null;
  readonly workspaceMode: SwarmWorkspaceMode;
  readonly worktreePath: string | null;
  readonly worktreeBranch: string | null;
  readonly worktreeBaseBranch: string | null;
  readonly brief: string;
  readonly sliceTarget: string | null;
  readonly state: SwarmMemberState;
  readonly pendingApprovalCount: number;
  readonly lastActivityAt: number;
  readonly createdAt: number;
  readonly killedAt: number | null;
}

export interface SwarmMessage {
  readonly id: SwarmMessageId;
  readonly swarmId: SwarmId;
  readonly seq: number;
  readonly senderName: string;
  readonly senderKind: SwarmSenderKind;
  readonly body: string;
  readonly mentions: readonly string[];
  readonly channel?: string;
  readonly threadId?: string;
  readonly requestId?: string;
  readonly createdAt: number;
}

export interface SwarmTask {
  readonly id: SwarmTaskId;
  readonly swarmId: SwarmId;
  readonly title: string;
  readonly description: string;
  readonly sliceTarget: string | null;
  readonly status: SwarmTaskStatus;
  readonly assignee: string | null;
  readonly dependsOn: readonly SwarmTaskId[];
  readonly note: string | null;
  readonly createdBy: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SwarmStats {
  readonly totalMembers: number;
  readonly activeWorkers: number;
  readonly workingCount: number;
  readonly waitingCount: number;
  readonly stoppedCount: number;
  readonly killedCount: number;
  readonly messageCount: number;
  readonly taskCounts: {
    readonly pending: number;
    readonly in_progress: number;
    readonly blocked: number;
    readonly done: number;
    readonly failed: number;
  };
}

export interface SwarmSnapshot {
  readonly team: SwarmTeam;
  readonly members: readonly SwarmMember[];
  readonly messages: readonly SwarmMessage[];
  readonly hasMoreMessages?: boolean;
  readonly tasks: readonly SwarmTask[];
  readonly stats: SwarmStats;
}

export interface SwarmSummary {
  readonly team: SwarmTeam;
  readonly stats: SwarmStats;
}

export const SwarmSettingsKey = {
  enabled: "swarm.enabled",
  maxWorkers: "swarm.maxWorkers",
  maxDepth: "swarm.maxDepth",
  stallThresholdSec: "swarm.stallThresholdSec",
} as const;
export type SwarmSettingsKey = (typeof SwarmSettingsKey)[keyof typeof SwarmSettingsKey];

export const SwarmErrorCode = {
  notFound: "swarm.not_found",
  memberNotFound: "swarm.member_not_found",
  taskNotFound: "swarm.task_not_found",
  invalidName: "swarm.invalid_name",
  nameTaken: "swarm.name_taken",
  limitReached: "swarm.limit_reached",
  memberBusy: "swarm.member_busy",
  memberKilled: "swarm.member_killed",
  teamClosed: "swarm.team_closed",
  forbidden: "swarm.forbidden",
  worktreeUnavailable: "swarm.worktree_unavailable",
  invalidArgs: "swarm.invalid_args",
} as const;
export type SwarmErrorCode = (typeof SwarmErrorCode)[keyof typeof SwarmErrorCode];

declare module "@sokami/contracts" {
  interface SettingValues {
    "swarm.enabled": boolean;
    "swarm.maxWorkers": number;
    "swarm.maxDepth": number;
    "swarm.stallThresholdSec": number;
  }

  interface Methods {
    "swarm/get": {
      params: {
        readonly swarmId?: SwarmId;
        readonly rootSessionId?: SessionId;
        readonly messageLimit?: number;
        readonly beforeSeq?: number;
      };
      result: { readonly snapshot: SwarmSnapshot | null };
    };
    "swarm/list": {
      params: { readonly projectId?: ProjectId; readonly includeClosed?: boolean };
      result: { readonly swarms: readonly SwarmSummary[] };
    };
    "swarm/create": {
      params: { readonly rootSessionId: SessionId; readonly title?: string };
      result: { readonly snapshot: SwarmSnapshot };
    };
    "swarm/setTitle": {
      params: { readonly swarmId: SwarmId; readonly title: string };
      result: { readonly team: SwarmTeam };
    };
    "swarm/addMember": {
      params: {
        readonly swarmId: SwarmId;
        readonly name: string;
        readonly brief: string;
        readonly modelId?: ModelId;
        readonly reasoning?: ReasoningLevel;
        readonly workspace?: SwarmWorkspaceInput;
        readonly fork?: string;
        readonly n?: number;
        readonly tasks?: readonly string[];
      };
      result: { readonly added: readonly SwarmMember[]; readonly snapshot: SwarmSnapshot };
    };
    "swarm/setMemberModel": {
      params: {
        readonly swarmId: SwarmId;
        readonly name: string;
        readonly modelId: ModelId;
        readonly reasoning?: ReasoningLevel;
        readonly resume?: boolean;
      };
      result: { readonly member: SwarmMember };
    };
    "swarm/stopMember": {
      params: { readonly swarmId: SwarmId; readonly name: string };
      result: { readonly member: SwarmMember };
    };
    "swarm/killMember": {
      params: {
        readonly swarmId: SwarmId;
        readonly name: string;
        readonly cleanupWorktree?: boolean;
        readonly force?: boolean;
      };
      result: { readonly member: SwarmMember; readonly worktreeRemoved: boolean };
    };
    "swarm/postMessage": {
      params: {
        readonly swarmId: SwarmId;
        readonly body: string;
        readonly channel?: string;
        readonly threadId?: string;
        readonly requestId?: string;
      };
      result: { readonly message: SwarmMessage; readonly woken: readonly string[] };
    };
    "swarm/integrateMember": {
      params: {
        readonly swarmId: SwarmId;
        readonly name: string;
        readonly targetBranch?: string;
        readonly strategy?: "merge" | "squash" | "cherry_pick" | "patch";
      };
      result: {
        readonly ok: boolean;
        readonly strategy: "merge" | "squash" | "cherry_pick" | "patch";
        readonly targetBranch: string;
        readonly mergedSha?: string;
        readonly autoCommitted?: boolean;
        readonly conflicts?: readonly string[];
        readonly message: string;
      };
    };
    "swarm/createTask": {
      params: {
        readonly swarmId: SwarmId;
        readonly title: string;
        readonly description?: string;
        readonly sliceTarget?: string;
        readonly assignee?: string | null;
        readonly dependsOn?: readonly SwarmTaskId[];
      };
      result: { readonly task: SwarmTask };
    };
    "swarm/updateTask": {
      params: {
        readonly swarmId: SwarmId;
        readonly taskId: SwarmTaskId;
        readonly title?: string;
        readonly description?: string;
        readonly sliceTarget?: string | null;
        readonly status?: SwarmTaskStatus;
        readonly assignee?: string | null;
        readonly dependsOn?: readonly SwarmTaskId[];
        readonly note?: string | null;
      };
      result: { readonly task: SwarmTask };
    };
    "swarm/deleteTask": {
      params: { readonly swarmId: SwarmId; readonly taskId: SwarmTaskId };
      result: { readonly deleted: boolean };
    };
    "swarm/close": {
      params: { readonly swarmId: SwarmId; readonly stopRunning?: boolean };
      result: { readonly team: SwarmTeam };
    };
  }

  interface Notifications {
    "swarm/updated": {
      readonly swarmId: SwarmId;
      readonly rootSessionId: SessionId;
    };
  }
}
