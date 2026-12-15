// Session event types, the Zod schema that checks every event read from disk, and the row decoder.

import {
  type ApprovalId,
  type ClarificationId,
  type ItemId,
  isId,
  type JsonObject,
  type JsonValue,
  type ModelId,
  type ModelProviderId,
  type ProjectId,
  type ResourceId,
  type SessionId,
  type StepId,
  type TurnId,
  type WorktreeId,
} from "@sokami/contracts";
import type {
  AssistantOutput,
  ModelContentPart,
  ModelErrorCode,
  ModelProtocol,
  ModelToolDefinition,
  ModelUsage,
  ReasoningLevel,
} from "@sokami/host-models/protocol";
import { z } from "zod";
import type {
  CacheBreakDiagnostic,
  ExecutorActivityStatus,
  ExecutorDiff,
  ExecutorUsage,
  ForkCut,
  InterruptReason,
  SessionExecutorRef,
  SessionWorktreeInfo,
  UserAttachment,
  UserMessageActor,
  UserMessageDelivery,
} from "./protocol.ts";

/** The provider a request went to, as it was then. No headers, switches or key: they are not model-visible. */
export interface ProviderSnapshot {
  id: ModelProviderId;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
}

/** The model a request used, as it was then. `modelId` is the name sent to the provider. */
export interface ModelSnapshot {
  id: ModelId;
  modelId: string;
  name: string;
}

/** The body of `step.started`: every variable input of one model request. */
export interface StepSnapshot {
  stepId: StepId;
  /** The assistant message this step will produce. */
  itemId: ItemId;
  promptVersion: number;
  /** The day in the Host's time zone, `YYYY-MM-DD`. */
  date: string;
  os: string;
  project: { name: string; path: string } | null;
  provider: ProviderSnapshot;
  model: ModelSnapshot;
  reasoning: ReasoningLevel;
  maxOutputTokens: number;
  /** Active permission mode when this step started (when `@sokami/host-permissions` is mounted). */
  permissionMode?: string;
}

/** The body of `title.requested`: every variable input of the title request. */
export interface TitleSnapshot {
  promptVersion: number;
  /** The user message that is the input. */
  itemId: ItemId;
  provider: ProviderSnapshot;
  model: ModelSnapshot;
  maxOutputTokens: number;
  /** Configured reasoning effort when auto-title uses non-`"off"` reasoning. */
  reasoning?: ReasoningLevel;
  /** Recorded custom title system prompt when overridden via `@sokami/host-prompts`. */
  systemPrompt?: string;
}

/** An event before it is appended: the type, the turn it belongs to and the body. */
export type NewEvent =
  | {
      type: "session.created";
      turnId: null;
      body: {
        projectId: ProjectId | null;
        modelId: ModelId;
        modelName?: string;
        protocol?: ModelProtocol | null;
        reasoning: ReasoningLevel;
        parentSessionId?: SessionId;
        kind?: "root" | "subagent";
        agentRole?: string;
        delegationDepth?: number;
        inheritedThroughSeq?: number;
        worktree?: SessionWorktreeInfo;
        executor?: SessionExecutorRef | null;
      };
    }
  | {
      type: "session.executor_changed";
      turnId: null;
      body: { executor: SessionExecutorRef | null };
    }
  | { type: "session.renamed"; turnId: null; body: { title: string; source: "user" | "auto"; usage?: ModelUsage } }
  | {
      type: "session.auxiliary_usage";
      turnId: null;
      body: { source: "precompaction" | "cache_warming" | "distillation"; usage: ModelUsage };
    }
  | {
      type: "session.meta_updated";
      turnId: null;
      body: {
        archivedAt?: number | null;
        pinned?: boolean;
        tags?: string[];
        worktree?: SessionWorktreeInfo | null;
      };
    }
  | {
      type: "session.model_changed";
      turnId: null;
      body: { modelId: ModelId; modelName?: string; protocol?: ModelProtocol | null; reasoning: ReasoningLevel };
    }
  | { type: "session.forked"; turnId: null; body: { from: { sessionId: SessionId; turnId: TurnId; cut: ForkCut } } }
  | { type: "session.rewound"; turnId: null; body: { fromTurnId: TurnId; keepThroughSeq: number } }
  | { type: "title.requested"; turnId: null; body: TitleSnapshot }
  | { type: "turn.started"; turnId: TurnId; body: { retryOf?: TurnId; executor?: SessionExecutorRef } }
  | {
      type: "user.message";
      turnId: TurnId;
      body: {
        itemId: ItemId;
        text: string;
        attachments?: UserAttachment[];
        delivery?: UserMessageDelivery;
        actor?: UserMessageActor;
        missingResourceIds?: ResourceId[];
      };
    }
  | { type: "context.message"; turnId: TurnId | null; body: { itemId: ItemId; source: string; text: string } }
  | { type: "tools.declared"; turnId: TurnId | null; body: { tools: ModelToolDefinition[] } }
  | { type: "step.started"; turnId: TurnId; body: StepSnapshot }
  | {
      type: "assistant.message";
      turnId: TurnId;
      body: { itemId: ItemId; stepId: StepId; output: AssistantOutput; cacheBreak?: CacheBreakDiagnostic };
    }
  | {
      type: "tool.call";
      turnId: TurnId;
      body: {
        itemId: ItemId;
        stepId: StepId;
        callId: string;
        toolName: string;
        arguments: JsonObject;
        cwd: string;
      };
    }
  | {
      type: "tool.result";
      turnId: TurnId;
      body: {
        itemId: ItemId;
        stepId: StepId;
        callId: string;
        toolName: string;
        content: ModelContentPart[];
        isError: boolean;
        truncated?: boolean;
        resourceIds?: ResourceId[];
        missingResourceIds?: ResourceId[];
        outputRef?: { resourceId: ResourceId; handleId: string; sha256: string };
        details?: JsonObject;
        durationMs: number;
        outcome: "completed" | "error" | "interrupted" | "denied";
      };
    }
  | {
      type: "permission.mode_changed";
      turnId: null;
      body: { previousMode: string; mode: string; reason?: string };
    }
  | {
      type: "approval.requested";
      turnId: TurnId;
      body: {
        approvalId: ApprovalId;
        toolName: string;
        summary: string;
        riskLevel: "low" | "medium" | "high" | "critical";
        reason: string;
        command?: string;
        paths?: string[];
      };
    }
  | {
      type: "approval.resolved";
      turnId: TurnId;
      body: {
        approvalId: ApprovalId;
        decision: "allow_once" | "allow_session" | "allow_always" | "deny" | "cancelled";
        reason?: string;
      };
    }
  | {
      type: "clarification.requested";
      turnId: TurnId;
      body: {
        clarificationId: ClarificationId;
        questionCount: number;
        titles: string[];
      };
    }
  | {
      type: "clarification.resolved";
      turnId: TurnId;
      body: {
        clarificationId: ClarificationId;
        cancelled: boolean;
        skippedAll: boolean;
        answerCount: number;
        answers?: Array<{
          questionId: string;
          selected: string[];
          customText?: string;
          skipped?: boolean;
        }>;
      };
    }
  | {
      type: "plan.proposed";
      turnId: TurnId;
      body: {
        itemId: ItemId;
        planId: ApprovalId;
        title: string;
        markdown: string;
        resourceId: ResourceId | null;
        missingResourceIds?: ResourceId[];
      };
    }
  | {
      type: "plan.resolved";
      turnId: TurnId;
      body: {
        itemId: ItemId;
        planId: ApprovalId;
        status: "approved_keep" | "approved_clear" | "revised" | "cancelled";
        feedback?: string;
      };
    }
  | {
      type: "plan.adopted";
      turnId: TurnId | null;
      body: {
        planId: ApprovalId;
        title: string;
        markdown: string;
        clearContext: boolean;
      };
    }
  | {
      type: "system.snapshot";
      turnId: null;
      body: { content: string; parts?: string[]; revision: string; source: "initial" | "refresh" };
    }
  | {
      type: "compaction.requested";
      turnId: null;
      body: {
        itemId: ItemId;
        mode: "prefix_replay" | "serialized_transcript";
        trigger: "manual" | "threshold" | "overflow";
        instructions?: string;
        modelId: ModelId;
        provider?: ProviderSnapshot;
        model?: ModelSnapshot;
        promptUsed?: string;
        firstKeptSeq: number;
      };
    }
  | {
      type: "compaction.completed";
      turnId: null;
      body: {
        itemId: ItemId;
        summary: string;
        firstKeptSeq: number;
        readFiles: string[];
        modifiedFiles: string[];
        promptUsed: string;
        status: "completed" | "failed" | "interrupted";
        error?: string;
        tokensBefore?: number;
        tokensAfter?: number;
        usage?: ModelUsage;
      };
    }
  | {
      type: "executor.input";
      turnId: TurnId;
      body: {
        executor: SessionExecutorRef;
        prompt: string;
        handoffUsed?: boolean;
        handoffMessageCount?: number;
        handoffDeferred?: boolean;
        nativeThreadId?: string;
      };
    }
  | {
      type: "executor.message_started";
      turnId: TurnId;
      body: {
        itemId: ItemId;
        executor: SessionExecutorRef;
        handoffSummary?: string;
      };
    }
  | {
      type: "executor.message";
      turnId: TurnId;
      body: {
        itemId: ItemId;
        executor: SessionExecutorRef;
        text: string;
        thinking?: string;
        handoffSummary?: string;
        outcome: "completed" | "interrupted" | "failed";
        error?: string;
        usage?: ExecutorUsage;
      };
    }
  | {
      type: "executor.activity_started";
      turnId: TurnId;
      body: {
        itemId: ItemId;
        activityId: string;
        executor: SessionExecutorRef;
        kind: string;
        title: string;
        detail?: string;
      };
    }
  | {
      type: "executor.activity_ended";
      turnId: TurnId;
      body: {
        itemId: ItemId;
        activityId: string;
        status: ExecutorActivityStatus;
        title?: string;
        detail?: string;
        output?: string;
        diffs?: ExecutorDiff[];
        durationMs: number;
      };
    }
  | {
      type: "turn.completed";
      turnId: TurnId;
      body: { status: "completed" | "interrupted" | "failed"; interruptReason?: InterruptReason; error?: string };
    };

/** An event of a session as it is saved. */
export type SessionEvent = NewEvent & {
  seq: number;
  createdAt: number;
};

/** The event of one type. */
export type EventOf<T extends SessionEvent["type"]> = Extract<SessionEvent, { type: T }>;

/** Enough to reconstruct timing and marker anchors. These records can never be replayed as model input. */
export type OutlineEvent =
  | SessionEvent
  | ({ seq: number; turnId: TurnId; createdAt: number } & (
      | {
          type:
            | "user.message"
            | "tool.call"
            | "plan.proposed"
            | "executor.message_started"
            | "executor.activity_started";
          body: { itemId: ItemId };
        }
      | { type: "step.started"; body: { itemId: ItemId; model: { id: ModelId; name: string } } }
      | { type: "assistant.message"; body: { itemId: ItemId; output: Pick<AssistantOutput, "usage" | "timing"> } }
      | { type: "tool.result"; body: Pick<EventOf<"tool.result">["body"], "itemId" | "durationMs" | "details"> }
    ));

/** The columns of `sessions_event` a row is decoded from. */
export interface EventRow {
  seq: unknown;
  type: unknown;
  turn_id: unknown;
  created_at: unknown;
  body_json: unknown;
}

function oneOf<T extends string>(table: Record<T, true>): z.ZodType<T> {
  return z.custom<T>((value) => typeof value === "string" && Object.hasOwn(table, value));
}

export const protocolSchema: z.ZodType<ModelProtocol> = oneOf<ModelProtocol>({
  "openai-completions": true,
  "openai-responses": true,
  "anthropic-messages": true,
  "google-generative-ai": true,
});

export const reasoningSchema: z.ZodType<ReasoningLevel> = oneOf<ReasoningLevel>({
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
});

const modelErrorCode = oneOf<ModelErrorCode>({
  "model.unavailable": true,
  "model.credential_unavailable": true,
  "model.unauthorized": true,
  "model.not_found": true,
  "model.rate_limited": true,
  "model.quota_exceeded": true,
  "model.context_overflow": true,
  "model.invalid_request": true,
  "model.image_unavailable": true,
  "model.refused": true,
  "model.network": true,
  "model.timeout": true,
  "model.server_error": true,
  "model.empty_response": true,
  "model.unknown": true,
});

const sessionId = z.custom<SessionId>((value) => isId("ses", value));
const sessionTurnId = z.custom<TurnId>((value) => isId("trn", value));
const stepId = z.custom<StepId>((value) => isId("stp", value));
const itemId = z.custom<ItemId>((value) => isId("itm", value));
const approvalId = z.custom<ApprovalId>((value) => isId("apr", value));
const clarificationId = z.custom<ClarificationId>((value) => isId("clr", value));
const modelId = z.custom<ModelId>((value) => isId("mdl", value));
const providerId = z.custom<ModelProviderId>((value) => isId("mpr", value));
const projectId = z.custom<ProjectId>((value) => isId("prj", value));
const resourceId = z.custom<ResourceId>((value) => isId("res", value));
const worktreeId = z.custom<WorktreeId>((value) => isId("wkt", value));
export const sessionWorktreeSchema: z.ZodType<SessionWorktreeInfo> = z.strictObject({
  id: worktreeId,
  path: z.string().min(1).max(4096),
  branch: z.string().min(1).max(256),
  baseBranch: z.string().min(1).max(256),
  inherited: z.boolean().exactOptional(),
});
const json = z.custom<JsonValue>((value) => value !== undefined);
const jsonObject = z.custom<JsonObject>(
  (value) => typeof value === "object" && value !== null && !Array.isArray(value),
);
export const interruptReasonSchema = oneOf<InterruptReason>({
  user: true,
  host_shutdown: true,
  host_restarted: true,
  schedule_timeout: true,
});

export const usage = z.looseObject({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  reasoningTokens: z.number().exactOptional(),
});

export const timing = z.looseObject({
  host: z
    .strictObject({
      preparationMs: z.number().finite().nonnegative(),
      requestMs: z.number().finite().nonnegative(),
      retries: z.number().int().nonnegative(),
      firstTextMs: z.number().finite().nonnegative().exactOptional(),
    })
    .exactOptional(),
  durationMs: z.number().finite().min(0),
  ttftMs: z.number().finite().min(0).exactOptional(),
  decodeMs: z.number().finite().min(0).exactOptional(),
});

export const userAttachmentSchema: z.ZodType<UserAttachment> = z.strictObject({
  resourceId,
  kind: z.enum(["image", "paste", "file"]),
  filename: z.string().max(255).nullable(),
  mimeType: z.string().min(1).max(128),
  sizeBytes: z.number().int().min(0),
  width: z.number().int().positive().nullable().exactOptional(),
  height: z.number().int().positive().nullable().exactOptional(),
  inlineText: z
    .string()
    .max(32 * 1024)
    .exactOptional(),
  lineCount: z.number().int().min(0).exactOptional(),
  charCount: z.number().int().min(0).exactOptional(),
});

const contentPartSchema: z.ZodType<ModelContentPart> = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({ type: z.literal("image"), mimeType: z.string(), data: z.string() }),
]);

const toolDefSchema: z.ZodType<ModelToolDefinition> = z.strictObject({
  name: z.string(),
  description: z.string(),
  parameters: jsonObject,
});

const output: z.ZodType<AssistantOutput> = z.looseObject({
  blocks: z.array(
    z.discriminatedUnion("type", [
      z.looseObject({ type: z.literal("text"), text: z.string() }),
      z.looseObject({
        type: z.literal("thinking"),
        text: z.string(),
        redacted: z.boolean().exactOptional(),
        durationMs: z.number().exactOptional(),
      }),
      z.looseObject({
        type: z.literal("toolCall"),
        id: z.string(),
        name: z.string(),
        arguments: jsonObject,
        argumentsError: z.string().exactOptional(),
      }),
    ]),
  ),
  outcome: z.enum(["completed", "truncated", "interrupted", "failed"]),
  rawFinishReason: z.string().exactOptional(),
  error: z
    .looseObject({ code: modelErrorCode, message: z.string(), rawMessage: z.string().exactOptional() })
    .exactOptional(),
  usage: usage.exactOptional(),
  timing: timing.exactOptional(),
  replay: z.looseObject({ adapter: z.string(), version: z.number(), data: json }).exactOptional(),
});

const provider = z.strictObject({
  id: providerId,
  name: z.string(),
  protocol: protocolSchema,
  baseUrl: z.string(),
});
const model = z.strictObject({ id: modelId, modelId: z.string(), name: z.string() });
const selection = z.strictObject({
  modelId,
  modelName: z.string().exactOptional(),
  protocol: protocolSchema.nullable().exactOptional(),
  reasoning: reasoningSchema,
});

export const sessionExecutorRefSchema: z.ZodType<SessionExecutorRef> = z.strictObject({
  kind: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]*$/),
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(120).exactOptional(),
});

const executorActivityStatusSchema: z.ZodType<ExecutorActivityStatus> = z.enum([
  "running",
  "completed",
  "error",
  "interrupted",
  "unknown",
]);

export const executorDiffSchema: z.ZodType<ExecutorDiff> = z.strictObject({
  path: z.string(),
  oldText: z.string().exactOptional(),
  newText: z.string().exactOptional(),
  patch: z.string().exactOptional(),
});

export const executorUsageSchema: z.ZodType<ExecutorUsage> = z.strictObject({
  inputTokens: z.number().min(0).exactOptional(),
  outputTokens: z.number().min(0).exactOptional(),
  cachedTokens: z.number().min(0).exactOptional(),
  contextUsed: z.number().min(0).exactOptional(),
  contextSize: z.number().min(0).exactOptional(),
  costAmount: z.number().min(0).exactOptional(),
  costCurrency: z.string().min(1).max(16).exactOptional(),
});

const eventSchema: z.ZodType<NewEvent> = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("session.created"),
    turnId: z.null(),
    body: z.strictObject({
      projectId: projectId.nullable(),
      modelId,
      modelName: z.string().exactOptional(),
      protocol: protocolSchema.nullable().exactOptional(),
      reasoning: reasoningSchema,
      parentSessionId: sessionId.exactOptional(),
      kind: z.enum(["root", "subagent"]).exactOptional(),
      agentRole: z.string().min(1).max(100).exactOptional(),
      delegationDepth: z.number().int().min(0).max(16).exactOptional(),
      inheritedThroughSeq: z.number().int().nonnegative().exactOptional(),
      worktree: sessionWorktreeSchema.exactOptional(),
      executor: sessionExecutorRefSchema.nullable().exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("session.executor_changed"),
    turnId: z.null(),
    body: z.strictObject({
      executor: sessionExecutorRefSchema.nullable(),
    }),
  }),
  z.strictObject({
    type: z.literal("session.auxiliary_usage"),
    turnId: z.null(),
    body: z.strictObject({ source: z.enum(["precompaction", "cache_warming", "distillation"]), usage }),
  }),
  z.strictObject({
    type: z.literal("session.renamed"),
    turnId: z.null(),
    body: z.strictObject({ title: z.string().min(1), source: z.enum(["user", "auto"]), usage: usage.exactOptional() }),
  }),
  z.strictObject({
    type: z.literal("session.meta_updated"),
    turnId: z.null(),
    body: z.strictObject({
      archivedAt: z.number().int().min(0).nullable().exactOptional(),
      pinned: z.boolean().exactOptional(),
      tags: z.array(z.string().trim().min(1).max(32)).max(20).exactOptional(),
      worktree: sessionWorktreeSchema.nullable().exactOptional(),
    }),
  }),
  z.strictObject({ type: z.literal("session.model_changed"), turnId: z.null(), body: selection }),
  z.strictObject({
    type: z.literal("session.forked"),
    turnId: z.null(),
    body: z.strictObject({
      from: z.strictObject({ sessionId, turnId: sessionTurnId, cut: z.enum(["after", "before"]) }),
    }),
  }),
  z.strictObject({
    type: z.literal("session.rewound"),
    turnId: z.null(),
    body: z.strictObject({
      fromTurnId: sessionTurnId,
      keepThroughSeq: z.number().int().min(1),
    }),
  }),
  z.strictObject({
    type: z.literal("title.requested"),
    turnId: z.null(),
    body: z.strictObject({
      promptVersion: z.number().int(),
      itemId,
      provider,
      model,
      maxOutputTokens: z.number(),
      reasoning: reasoningSchema.exactOptional(),
      systemPrompt: z.string().exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("turn.started"),
    turnId: sessionTurnId,
    body: z.strictObject({
      retryOf: sessionTurnId.exactOptional(),
      executor: sessionExecutorRefSchema.exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("user.message"),
    turnId: sessionTurnId,
    body: z.strictObject({
      itemId,
      text: z.string(),
      attachments: z.array(userAttachmentSchema).exactOptional(),
      missingResourceIds: z.array(resourceId).nonempty().exactOptional(),
      delivery: z.enum(["normal", "steer", "queue"]).exactOptional(),
      actor: z.enum(["human", "subagent", "schedule", "channel", "system"]).exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("context.message"),
    turnId: sessionTurnId.nullable(),
    body: z.strictObject({ itemId, source: z.string(), text: z.string() }),
  }),
  z.strictObject({
    type: z.literal("tools.declared"),
    turnId: sessionTurnId.nullable(),
    body: z.strictObject({ tools: z.array(toolDefSchema) }),
  }),
  z.strictObject({
    type: z.literal("step.started"),
    turnId: sessionTurnId,
    body: z.strictObject({
      stepId,
      itemId,
      promptVersion: z.number().int(),
      date: z.string(),
      os: z.string(),
      project: z.strictObject({ name: z.string(), path: z.string() }).nullable(),
      provider,
      model,
      reasoning: reasoningSchema,
      maxOutputTokens: z.number(),
      permissionMode: z.string().exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("assistant.message"),
    turnId: sessionTurnId,
    body: z.strictObject({
      itemId,
      stepId,
      output,
      cacheBreak: z
        .strictObject({
          reason: z.enum([
            "tools_changed",
            "system_changed",
            "prefix_mutated",
            "params_changed",
            "ttl_or_upstream_evicted",
          ]),
          prevPromptTokens: z.number().finite().min(0),
          cacheReadTokens: z.number().finite().min(0),
          cacheWriteTokens: z.number().finite().min(0),
          inputTokens: z.number().finite().min(0),
          elapsedMs: z.number().finite().min(0),
          addedTools: z.array(z.string()).exactOptional(),
          removedTools: z.array(z.string()).exactOptional(),
          modifiedTools: z.array(z.string()).exactOptional(),
          firstDiffIndex: z.number().int().min(0).exactOptional(),
          changedParams: z.array(z.string()).exactOptional(),
        })
        .exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("tool.call"),
    turnId: sessionTurnId,
    body: z.strictObject({
      itemId,
      stepId,
      callId: z.string(),
      toolName: z.string(),
      arguments: jsonObject,
      cwd: z.string(),
    }),
  }),
  z.strictObject({
    type: z.literal("tool.result"),
    turnId: sessionTurnId,
    body: z.strictObject({
      itemId,
      stepId,
      callId: z.string(),
      toolName: z.string(),
      content: z.array(contentPartSchema),
      isError: z.boolean(),
      truncated: z.boolean().exactOptional(),
      resourceIds: z.array(resourceId).exactOptional(),
      missingResourceIds: z.array(resourceId).nonempty().exactOptional(),
      outputRef: z
        .strictObject({
          resourceId,
          handleId: z.string().regex(/^out_[0-9a-f]{32}$/),
          sha256: z.string().regex(/^[0-9a-f]{64}$/),
        })
        .exactOptional(),
      details: jsonObject.exactOptional(),
      durationMs: z.number(),
      outcome: z.enum(["completed", "error", "interrupted", "denied"]),
    }),
  }),
  z.strictObject({
    type: z.literal("permission.mode_changed"),
    turnId: z.null(),
    body: z.strictObject({
      previousMode: z.string(),
      mode: z.string(),
      reason: z.string().exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("approval.requested"),
    turnId: sessionTurnId,
    body: z.strictObject({
      approvalId,
      toolName: z.string(),
      summary: z.string(),
      riskLevel: z.enum(["low", "medium", "high", "critical"]),
      reason: z.string(),
      command: z.string().exactOptional(),
      paths: z.array(z.string()).exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("approval.resolved"),
    turnId: sessionTurnId,
    body: z.strictObject({
      approvalId,
      decision: z.enum(["allow_once", "allow_session", "allow_always", "deny", "cancelled"]),
      reason: z.string().exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("clarification.requested"),
    turnId: sessionTurnId,
    body: z.strictObject({
      clarificationId,
      questionCount: z.number().int().min(0),
      titles: z.array(z.string()),
    }),
  }),
  z.strictObject({
    type: z.literal("clarification.resolved"),
    turnId: sessionTurnId,
    body: z.strictObject({
      clarificationId,
      cancelled: z.boolean(),
      skippedAll: z.boolean(),
      answerCount: z.number().int().min(0),
      answers: z
        .array(
          z.strictObject({
            questionId: z.string(),
            selected: z.array(z.string()),
            customText: z.string().exactOptional(),
            skipped: z.boolean().exactOptional(),
          }),
        )
        .exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("plan.proposed"),
    turnId: sessionTurnId,
    body: z.strictObject({
      itemId,
      planId: approvalId,
      title: z.string(),
      markdown: z.string(),
      resourceId: resourceId.nullable(),
      missingResourceIds: z.array(resourceId).nonempty().exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("plan.resolved"),
    turnId: sessionTurnId,
    body: z.strictObject({
      itemId,
      planId: approvalId,
      status: z.enum(["approved_keep", "approved_clear", "revised", "cancelled"]),
      feedback: z.string().exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("plan.adopted"),
    turnId: sessionTurnId.nullable(),
    body: z.strictObject({
      planId: approvalId,
      title: z.string(),
      markdown: z.string(),
      clearContext: z.boolean(),
    }),
  }),
  z.strictObject({
    type: z.literal("system.snapshot"),
    turnId: z.null(),
    body: z.strictObject({
      content: z.string(),
      parts: z.array(z.string()).exactOptional(),
      revision: z.string(),
      source: z.enum(["initial", "refresh"]),
    }),
  }),
  z.strictObject({
    type: z.literal("compaction.requested"),
    turnId: z.null(),
    body: z.strictObject({
      itemId,
      mode: z.enum(["prefix_replay", "serialized_transcript"]),
      trigger: z.enum(["manual", "threshold", "overflow"]),
      instructions: z.string().exactOptional(),
      modelId,
      provider: provider.exactOptional(),
      model: model.exactOptional(),
      promptUsed: z.string().exactOptional(),
      firstKeptSeq: z.number().int().min(1),
    }),
  }),
  z.strictObject({
    type: z.literal("compaction.completed"),
    turnId: z.null(),
    body: z.strictObject({
      itemId,
      summary: z.string(),
      firstKeptSeq: z.number().int().min(1),
      readFiles: z.array(z.string()),
      modifiedFiles: z.array(z.string()),
      promptUsed: z.string(),
      status: z.enum(["completed", "failed", "interrupted"]),
      error: z.string().exactOptional(),
      tokensBefore: z.number().exactOptional(),
      tokensAfter: z.number().exactOptional(),
      usage: usage.exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("executor.input"),
    turnId: sessionTurnId,
    body: z.strictObject({
      executor: sessionExecutorRefSchema,
      prompt: z.string(),
      handoffUsed: z.boolean().exactOptional(),
      handoffMessageCount: z.number().int().min(0).exactOptional(),
      handoffDeferred: z.boolean().exactOptional(),
      nativeThreadId: z.string().exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("executor.message_started"),
    turnId: sessionTurnId,
    body: z.strictObject({
      itemId,
      executor: sessionExecutorRefSchema,
      handoffSummary: z.string().exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("executor.message"),
    turnId: sessionTurnId,
    body: z.strictObject({
      itemId,
      executor: sessionExecutorRefSchema,
      text: z.string(),
      thinking: z.string().exactOptional(),
      handoffSummary: z.string().exactOptional(),
      outcome: z.enum(["completed", "interrupted", "failed"]),
      error: z.string().exactOptional(),
      usage: executorUsageSchema.exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("executor.activity_started"),
    turnId: sessionTurnId,
    body: z.strictObject({
      itemId,
      activityId: z.string().min(1),
      executor: sessionExecutorRefSchema,
      kind: z.string(),
      title: z.string(),
      detail: z.string().exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("executor.activity_ended"),
    turnId: sessionTurnId,
    body: z.strictObject({
      itemId,
      activityId: z.string().min(1),
      status: executorActivityStatusSchema,
      title: z.string().exactOptional(),
      detail: z.string().exactOptional(),
      output: z.string().exactOptional(),
      diffs: z.array(executorDiffSchema).exactOptional(),
      durationMs: z.number().min(0),
    }),
  }),
  z.strictObject({
    type: z.literal("turn.completed"),
    turnId: sessionTurnId,
    body: z
      .strictObject({
        status: z.enum(["completed", "interrupted", "failed"]),
        interruptReason: interruptReasonSchema.exactOptional(),
        error: z.string().exactOptional(),
      })
      .refine((body) => (body.status === "interrupted") === (body.interruptReason !== undefined)),
  }),
]);

export function decodeEvent(sessionId: SessionId, row: EventRow): SessionEvent {
  const { seq, created_at: createdAt, body_json: bodyJson } = row;
  const fail = (cause: unknown): Error =>
    new Error(`Session ${sessionId}: invalid event at seq ${String(seq)}`, { cause });
  if (typeof seq !== "number" || typeof createdAt !== "number" || typeof bodyJson !== "string") {
    throw fail(new Error("Malformed row"));
  }
  let body: unknown;
  try {
    body = JSON.parse(bodyJson);
  } catch (error) {
    throw fail(error);
  }
  const parsed = eventSchema.safeParse({ type: row.type, turnId: row.turn_id, body });
  if (!parsed.success) throw fail(parsed.error);
  return { ...parsed.data, seq, createdAt };
}
