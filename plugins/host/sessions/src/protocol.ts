// The Host plugin's contract with the GUI: summaries, turns, items, queue, RPC methods and notifications.
// Types and constants only.

import type {
  ApprovalId,
  ItemId,
  JsonObject,
  Methods,
  ModelId,
  ModelProviderId,
  PermissionMode,
  ProjectId,
  QueuedMessageId,
  ResourceId,
  SendReceipt,
  SessionId,
  StepId,
  TurnId,
  WorktreeId,
} from "@sokami/contracts";
import type {
  AssistantBlock,
  AssistantOutcome,
  ModelContentPart,
  ModelError,
  ModelProtocol,
  ModelStreamEvent,
  ModelTiming,
  ModelUsage,
  ReasoningLevel,
} from "@sokami/host-models/protocol";

export type { SendReceipt } from "@sokami/contracts";

/** How a turn ended, or that it has not. */
export type TurnStatus = "running" | "completed" | "interrupted" | "failed";

/** Why a turn was cut short. */
export type InterruptReason = "user" | "host_shutdown" | "host_restarted" | "schedule_timeout";

/** How a user message was delivered into a session. */
export type UserMessageDelivery = "normal" | "steer" | "queue";

/** Provenance of a `user.message` event; only `"human"` may serve as Guardian `<user-instruction>`. */
export type UserMessageActor = "human" | "subagent" | "schedule" | "channel" | "system";

/** Queue mode when sending a message while a turn is already running. */
export type QueueMode = "steer" | "queue";

/** Lifecycle status of one tool call item. */
export type ToolCallStatus = "running" | "completed" | "error" | "interrupted" | "denied";

/** Transient pre-execution phase while a tool call is waiting on Guardian auto-review or manual approval. */
export type ToolCallPhase = "guardian_reviewing" | "awaiting_approval";

/** Reference to an external `TurnExecutor` owning a session or having produced a turn. */
export interface SessionExecutorRef {
  /** Executor kind registered via `ctx.sessions.registerTurnExecutor` (e.g. `"ext.acp"`). */
  kind: string;
  /** Executor-owned target identifier (e.g. `agt_...`). */
  id: string;
  /** Snapshot display name shown in badges and historical attributions when the plugin is offline. */
  name?: string;
}

/** Lifecycle status of one external executor activity item (e.g. ACP tool call). */
export type ExecutorActivityStatus = "running" | "completed" | "error" | "interrupted" | "unknown";

/** Portable file diff carried by an external executor activity item (ACP v1 old/new text or v2 git patch). */
export interface ExecutorDiff {
  path: string;
  oldText?: string;
  newText?: string;
  patch?: string;
}

/** Lightweight token, context-window, and cost usage reported by an external executor. */
export interface ExecutorUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  contextUsed?: number;
  contextSize?: number;
  costAmount?: number;
  costCurrency?: string;
}

/** One intact user or assistant text entry returned by `ctx.sessions.transcript(sessionId)`. */
export interface TranscriptMessage {
  turnId?: TurnId;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  executor?: SessionExecutorRef;
}

/** The work one user input led to. */
export interface Turn {
  id: TurnId;
  status: TurnStatus;
  /** Always there with `interrupted`, never otherwise. */
  interruptReason?: InterruptReason;
  /** The turn this one retries. A turn something else retries is superseded. */
  retryOf?: TurnId;
  /** Present when this turn was executed by an external `TurnExecutor` instead of Sokami's native loop. */
  executor?: SessionExecutorRef;
  /** Optional turn-level failure detail (used by external executors when no item carries a `ModelError`). */
  error?: string;
  startedAt: number;
  /** Missing while the turn runs. */
  completedAt?: number;
}

/** One attachment carried by a user message or draft (always backed by `@sokami/host-resources` or inline paste). */
export interface UserAttachment {
  resourceId: ResourceId;
  kind: "image" | "paste" | "file";
  filename: string | null;
  mimeType: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  /** Small pasted text (<= 32 KiB) may carry inline text directly; larger pastes spill to `resources` on disk. */
  inlineText?: string;
  lineCount?: number;
  charCount?: number;
}

export interface UserMessageItem {
  type: "userMessage";
  id: ItemId;
  startedAt: number;
  completedAt: number;
  text: string;
  attachments?: UserAttachment[];
  /** Historical snapshot of unavailable resources when this branch was created. */
  missingResourceIds?: ResourceId[];
  delivery?: UserMessageDelivery;
}

/** Attribution category when an established prompt cache prefix drops below 50% hit rate. */
export type CacheBreakReason =
  | "tools_changed"
  | "system_changed"
  | "prefix_mutated"
  | "params_changed"
  | "ttl_or_upstream_evicted";

/** Compact attribution attached to an assistant step when a prompt cache break is detected. */
export interface CacheBreakDiagnostic {
  reason: CacheBreakReason;
  prevPromptTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  inputTokens: number;
  /** Elapsed wall-clock time since the prior settled step in milliseconds. */
  elapsedMs: number;
  addedTools?: string[];
  removedTools?: string[];
  modifiedTools?: string[];
  firstDiffIndex?: number;
  changedParams?: string[];
}

export interface AssistantMessageItem {
  type: "assistantMessage";
  id: ItemId;
  stepId: StepId;
  startedAt: number;
  /** Missing while the message is being generated. */
  completedAt?: number;
  /** What of the request's snapshot the interface shows; the names are those of that moment. */
  request: {
    provider: { id: ModelProviderId; name: string; baseUrl: string };
    model: { id: ModelId; modelId: string; name: string };
    reasoning: ReasoningLevel;
  };
  /** While generating: what has arrived so far. */
  blocks: AssistantBlock[];
  /** Present only while an automatic transient retry countdown is waiting before the next attempt. */
  retrying?: {
    attempt: number;
    maxAttempts: number;
    delayMs: number;
    retryAt: number;
    errorCode: ModelError["code"];
  };
  /** There once the generation ended. */
  outcome?: AssistantOutcome;
  /** There with `failed`. */
  error?: ModelError;
  usage?: ModelUsage;
  /** Monotonic timing measured for this assistant step's model request, when recorded. */
  timing?: ModelTiming;
  /** Present when this step's cache read dropped unexpectedly relative to the preceding settled step. */
  cacheBreak?: CacheBreakDiagnostic;
}

export interface ToolCallItem {
  type: "toolCall";
  id: ItemId;
  stepId: StepId;
  callId: string;
  toolName: string;
  arguments: JsonObject;
  cwd: string;
  status: ToolCallStatus;
  /** Transient pre-execution phase while `status === "running"` (not persisted; cleared on completion). */
  phase?: ToolCallPhase;
  startedAt: number;
  completedAt?: number;
  /** Incremental streaming preview while running (not persisted; replaced by final content on completion). */
  outputPreview?: string;
  content?: ModelContentPart[];
  isError?: boolean;
  truncated?: boolean;
  resourceIds?: ResourceId[];
  /** Exact archived output reference when the tool result recorded one. Other resources may be unrelated attachments. */
  outputResourceId?: ResourceId;
  /** Historical snapshot of unavailable resources when this branch was created. */
  missingResourceIds?: ResourceId[];
  details?: JsonObject;
  durationMs?: number;
}

export type PlanProposalStatus = "pending" | "approved_keep" | "approved_clear" | "revised" | "cancelled";

export interface PlanProposalItem {
  type: "planProposal";
  id: ItemId;
  planId: ApprovalId;
  title: string;
  markdown: string;
  resourceId: ResourceId | null;
  /** Historical snapshot of unavailable resources when this branch was created. */
  missingResourceIds?: ResourceId[];
  status: PlanProposalStatus;
  feedback?: string;
  startedAt: number;
  completedAt?: number;
}

export interface ExecutorMessageItem {
  type: "executorMessage";
  id: ItemId;
  executor: SessionExecutorRef;
  startedAt: number;
  completedAt?: number;
  text: string;
  thinking?: string;
  /** Human-readable portable handoff summary banner when history was handed off on this turn. */
  handoffSummary?: string;
  outcome?: "completed" | "interrupted" | "failed";
  error?: string;
  usage?: ExecutorUsage;
}

export interface ExecutorActivityItem {
  type: "executorActivity";
  id: ItemId;
  activityId: string;
  executor: SessionExecutorRef;
  kind: string;
  title: string;
  status: ExecutorActivityStatus;
  detail?: string;
  output?: string;
  diffs?: ExecutorDiff[];
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
}

/** What the conversation shows and the model context is made of. */
export interface DeferredItem {
  version: number;
  bytes: number;
}
export type Item = (
  | UserMessageItem
  | AssistantMessageItem
  | ToolCallItem
  | PlanProposalItem
  | ExecutorMessageItem
  | ExecutorActivityItem
) & { deferred?: DeferredItem };

/** A pending user message waiting to steer the current turn or run in the next turn. */
export interface QueuedMessage {
  id: QueuedMessageId;
  sessionId: SessionId;
  mode: QueueMode;
  position: number;
  text: string;
  attachments?: UserAttachment[];
  /** True when retained after an interrupted/failed/restarted turn; excluded from automatic dequeue until manually promoted. */
  paused?: boolean;
  /** Last hook rejection. Editing retains the pause until an explicit retry. */
  blockedReason?: string;
  /** Provenance recorded when the message was enqueued so drained `user.message` events preserve actor identity. */
  actor?: UserMessageActor;
  createdAt: number;
  updatedAt: number;
}

/** Managed Git worktree bound to an isolated root session or subagent session. */
export interface SessionWorktreeInfo {
  id: WorktreeId;
  path: string;
  branch: string;
  baseBranch: string;
  /** True when inherited from a parent session (`workspace/isolation: "inherit"`); child must never delete it. */
  inherited?: boolean;
}

/** The part of a session the sidebar and the title bar show. */
export interface SessionSummary {
  id: SessionId;
  /** The registered project of the session; `null` without one and when it was removed. */
  projectId: ProjectId | null;
  /** The session's project once it was removed: its ID, and the name and path it had then; `null` otherwise. */
  removedProject: { id: ProjectId; name: string; path: string } | null;
  /** Empty: no message yet and never renamed. */
  title: string;
  modelId: ModelId;
  /** Selected wire protocol for multi-protocol models, or `null` to use the model's default protocol. */
  protocol: ModelProtocol | null;
  reasoning: ReasoningLevel;
  /** When the session was created; for a fork, when it was forked. */
  createdAt: number;
  /** When the last turn started; `createdAt` when none has started since the session was created or forked. */
  lastActivityAt: number;
  lastTurn: { id: TurnId; status: TurnStatus; interruptReason?: InterruptReason } | null;
  /** Present when this session is a child subagent spawned by another session. */
  parentSessionId?: SessionId;
  /** Present (`"subagent"`) when this session is a delegated child agent; omitted for root sessions. */
  kind?: "subagent";
  /** Human-readable role label for a subagent session (e.g. `"researcher"`, `"coder"`). */
  agentRole?: string;
  /** Nesting depth (`>= 1`) for subagent sessions; omitted for root sessions (`0`). */
  delegationDepth?: number;
  /** Managed Git worktree bound to this session when created in worktree-isolated mode. */
  worktree?: SessionWorktreeInfo;
  /** Epoch ms when the session was archived; omitted when active. */
  archivedAt?: number;
  /** Present (`true`) when pinned to the top of its sidebar section. */
  pinned?: boolean;
  /** User-assigned tags for filtering and organization; omitted when empty. */
  tags?: string[];
  /** Active external `TurnExecutor` for future turns, omitted when using Sokami's native Agent loop. */
  executor?: SessionExecutorRef | null;
}

/**
 * Where a fork cuts its source at a turn: `after` keeps everything up to the end of that turn, `before` keeps
 * what came before the turn's message was first sent.
 */
export type ForkCut = "after" | "before";

export type CompactionTrigger = "manual" | "threshold" | "overflow";
export type CompactionMode = "prefix_replay" | "serialized_transcript";
export type CompactionStatus = "running" | "completed" | "failed" | "interrupted";

/** One compaction checkpoint in a session timeline (rendered as a collapsible Marker). */
export interface CompactionEntry {
  /** An excerpt only. Resolve by id and afterSeq before showing the full checkpoint. */
  deferred?: true;
  id: ItemId;
  /** The turn immediately preceding this compaction, or `null` if none. */
  afterTurnId: TurnId | null;
  /** Present (`true`) when compacted after `session.forked` before the forked session's first own turn. */
  afterFork?: true;
  afterSeq: number;
  firstKeptSeq: number;
  status: CompactionStatus;
  trigger: CompactionTrigger;
  mode: CompactionMode;
  summary: string;
  readFiles: string[];
  modifiedFiles: string[];
  tokensBefore?: number;
  tokensAfter?: number;
  error?: string;
  createdAt: number;
  completedAt?: number;
}

/** A visual divider in the conversation timeline marking a model/reasoning/protocol or permission mode switch. */
export type SessionMarker =
  | {
      kind: "model";
      /** `seq` of the latest underlying `session.model_changed` event represented by this marker. */
      seq: number;
      createdAt: number;
      /** Turn this switch belongs inside (mid-turn) or immediately after (between turns). */
      turnId: TurnId;
      /** Last item started before the switch when switched mid-turn; `null` between turns or at turn end. */
      afterItemId: ItemId | null;
      /** Present (`true`) when the switch happened after `session.forked` before the forked session's first own turn. */
      afterFork?: true;
      modelId: ModelId;
      modelName: string;
      protocol: ModelProtocol | null;
      reasoning: ReasoningLevel;
      previousModelId: ModelId;
      previousModelName: string;
      previousProtocol: ModelProtocol | null;
      previousReasoning: ReasoningLevel;
    }
  | {
      kind: "permissionMode";
      /** `seq` of the latest underlying `permission.mode_changed` event represented by this marker. */
      seq: number;
      createdAt: number;
      /** Turn this switch belongs inside (mid-turn) or immediately after (between turns). */
      turnId: TurnId;
      /** Last item started before the switch when switched mid-turn; `null` between turns or at turn end. */
      afterItemId: ItemId | null;
      /** Present (`true`) when the switch happened after `session.forked` before the forked session's first own turn. */
      afterFork?: true;
      previousMode: string;
      mode: string;
    };

export interface ContextBucketBreakdown {
  tokens: number;
  chars: number;
  imageCount: number;
  /** Share of total estimated tokens in `[0, 1]`. */
  ratio: number;
}

/** Lightweight live context usage summary broadcast via `session/contextUsage`. */
export interface ContextUsageSummary {
  totalTokens: number;
  contextWindow: number;
  /** `totalTokens / contextWindow` clamped to `[0, 1]`. */
  ratio: number;
  /** True when `totalTokens` is anchored to a recent provider `usage` response rather than pure estimation. */
  anchored: boolean;
  /** True when the session's locked `system.snapshot` differs from the latest configured prompt revision. */
  promptOutdated: boolean;
  buckets: {
    systemPrompt: ContextBucketBreakdown;
    rulesAndEnv: ContextBucketBreakdown;
    toolDefinitions: ContextBucketBreakdown;
    conversation: ContextBucketBreakdown;
    toolOutputs: ContextBucketBreakdown;
    attachments: ContextBucketBreakdown;
  };
}

export interface ContextMessagePreview {
  role: "user" | "assistant" | "toolResult";
  preview: string;
  estimatedTokens: number;
}

/** Full context inspection payload returned by `session/inspectContext`. */
export interface ContextInspection {
  usage: ContextUsageSummary;
  lockedPromptRevision: string | null;
  currentPromptRevision: string | null;
  loadedRuleFiles: string[];
  systemPromptPreview: string;
  toolCount: number;
  messageCount: number;
  messagesPreview: ContextMessagePreview[];
  /** Most recent prompt cache break recorded in the active window, if any. */
  lastCacheBreak?: CacheBreakDiagnostic;
}

/** Settings keys owned by `@sokami/host-sessions`. */
export const SessionSettingsKey = {
  autoTitle: "sessions.autoTitle",
  titleModel: "sessions.titleModel",
  titleReasoning: "sessions.titleReasoning",
  compactionEnabled: "sessions.compactionEnabled",
  compactionThreshold: "sessions.compactionThreshold",
  compactionModel: "sessions.compactionModel",
  compactionReasoning: "sessions.compactionReasoning",
  cacheWarmingEnabled: "sessions.cacheWarmingEnabled",
} as const;
export type SessionSettingsKey = (typeof SessionSettingsKey)[keyof typeof SessionSettingsKey];

/** Aggregated provider token usage totals for one category of session requests. */
export interface SessionUsageTotals {
  /** Uncached prompt input tokens. */
  inputTokens: number;
  /** Output tokens (thinking included). */
  outputTokens: number;
  /** Prompt tokens served from provider cache. */
  cacheReadTokens: number;
  /** Prompt tokens written into provider cache. */
  cacheWriteTokens: number;
  /** Subset of output tokens spent on thinking/reasoning, when reported. */
  reasoningTokens: number;
}

/** Whole-log conversation telemetry folded on the Host and pushed after settled steps, tools, or compactions. */
export interface SessionStats {
  /** History copied at the last fork. Never added to this branch's new usage. */
  inherited?: { mainTokens: number; auxiliaryTokens: number };
  /** Subtotals of actual reported usage. Missing usage is never inferred from estimates. */
  auxiliaryTokens?: Partial<
    Record<"precompaction" | "cache_warming" | "distillation" | "guardian" | "title" | "compaction", number>
  >;
  missingUsageSteps?: number;
  hostTiming?: {
    steps: number;
    preparationMs: number;
    requestMs: number;
    retries: number;
    firstTextMs: number;
    firstTextTurns: number;
  };
  /** Distinct non-superseded turns with at least one settled assistant step. */
  turns: number;
  /** Total settled assistant steps across the session log. */
  steps: number;
  /** Summed model wall time across settled steps (ms). */
  llmMs: number;
  /** Summed tool execution wall time across settled tool calls (ms). */
  toolMs: number;
  /** Summed time-to-first-token across `ttftSteps` (ms). */
  ttftMs: number;
  /** Settled steps carrying a recorded `timing.ttftMs`. */
  ttftSteps: number;
  /** Summed decode wall time across steps carrying `timing.decodeMs` and `usage.outputTokens` (ms). */
  decodeMs: number;
  /** Summed provider output tokens over those decode-timed steps. */
  decodeTokens: number;
  /** Fallback wall time (ms) over legacy pre-timing steps that reported `usage.outputTokens`. */
  legacyOutputMs: number;
  /** Fallback output tokens over those legacy pre-timing steps. */
  legacyOutputTokens: number;
  /** Main conversation model usage (pure KV cache hit basis, excluding compaction/auto-title/Guardian review). */
  usage: SessionUsageTotals;
  /** Auxiliary request usage (compaction + auto-title + Guardian auto-review), tracked separately so main cache hit stays honest. */
  auxiliaryUsage: SessionUsageTotals;
}

export type SessionTodoStatus = "pending" | "in_progress" | "completed";

export interface SessionTodoItem {
  content: string;
  status: SessionTodoStatus;
}

/** Latest active in-session task checklist projected from `todo_write` tool results. */
export interface SessionTodoState {
  todos: SessionTodoItem[];
  explanation?: string;
  updatedAt: number;
  turnId: TurnId;
  callId: string;
}

/** Exclusive boundary within the same active history. */
export interface SessionHistoryCursor {
  generation: number;
  beforeSeq: number;
}

/** Strictly newer history in a detached reading window, independent of the subscription cursor. */
export interface SessionNewerCursor {
  generation: number;
  afterSeq: number;
}

export interface SessionWindow extends SessionContent {
  newerCursor?: SessionNewerCursor;
}

export interface SessionContent {
  /** Incremental responses leave the previously loaded timeline intact when unchanged. */
  timelineUnchanged?: true;
  olderCursor?: SessionHistoryCursor;
  turnOffset?: number;
  subscriptionCursor?: number;
  /** The `seq` of the session's last event: what the content corresponds to. */
  seq: number;
  /** Chronological. A page boundary can split a single dense turn. */
  turns: {
    turn: Turn;
    items: Item[];
    /** The page omits earlier or later items in this same turn. Deltas always carry complete turns. */
    partialStart?: true;
    partialEnd?: true;
  }[];
  /** Compaction checkpoints covered by this page, when any exist. */
  compactions?: CompactionEntry[];
  /** Coalesced model / reasoning / protocol and permission-mode switch markers in chronological order. */
  markers?: SessionMarker[];
  /** Whole-log telemetry and token usage totals, present once any step, tool, or auxiliary usage exists. */
  stats?: SessionStats;
  /** Active in-session task checklist (`todo_write`), omitted when cleared or never created. */
  todos?: SessionTodoState;
  /**
   * There for a forked session: the session and the turn it was forked at, and how many of its turns, counted
   * from the first, were copied from there. The source may be gone by now.
   */
  forkedFrom?: { sessionId: SessionId; turnId: TurnId; cut: ForkCut; inheritedTurns: number };
}

/** Self-contained quote in a pending message. The Markdown block is recorded verbatim on send. */
export interface DraftQuote {
  readonly id: string;
  readonly kind: "code" | "diff-comment" | "diagnostic";
  readonly label: string;
  readonly detail?: string;
  readonly markdown: string;
  readonly filePath?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  /** Source coordinates for inline review, even when the quote belongs to a parent session. */
  readonly review?: {
    readonly sessionId: SessionId;
    readonly turnId: TurnId;
    readonly display: string;
    readonly side: "old" | "new";
    readonly commentOffset: number;
  };
}

/** Text, attachments and quotes are one revision, including an explicit clear. */
export interface DraftRecord {
  text: string;
  quotes?: DraftQuote[];
  attachments?: UserAttachment[];
  revision: number;
}

export type DraftTarget = { kind: "session"; sessionId: SessionId } | { kind: "new"; projectId: ProjectId | null };

/** What `item/delta` carries: stream events of the model layer or live tool/executor output while executing. */
export type ItemDelta =
  | Extract<
      ModelStreamEvent,
      { type: "text.delta" | "thinking.delta" | "toolcall.start" | "toolcall.delta" | "block.end" | "retrying" }
    >
  | { type: "tool.delta"; stream?: "stdout" | "stderr" | "info"; text: string }
  | { type: "tool.phase"; phase: ToolCallPhase | null }
  | { type: "executor.text"; text: string }
  | { type: "executor.thinking"; text: string }
  | {
      type: "executor.activity";
      title?: string;
      detail?: string;
      output?: string;
      appendOutput?: string;
      diffs?: ExecutorDiff[];
      status?: ExecutorActivityStatus;
    };

export type ExecutionStopRequest =
  | { scope: "all"; operationId?: string }
  | { scope: "session"; sessionId: SessionId; includeDescendants: boolean; operationId?: string };
export interface ExecutionStopResult {
  sessionId: SessionId;
  kind: "turn" | "compaction" | "job";
  id: string;
  state: "stopped" | "alreadyEnded" | "failed" | "unconfirmed";
  reason?: string;
}
export interface ExecutionStopReceipt {
  operationId: string;
  /** Settled only means that each target reported a result. Check individual states. */
  status: "stopping" | "settled" | "interrupted";
  durable?: false;
  results: ExecutionStopResult[];
}

/** Session actions permitted by connection origin and executor. Runtime state and turn ownership are checked separately. */
export const SESSION_ACTIONS = {
  "session/rename": "metadata",
  "session/updateMeta": "metadata",
  "session/setModel": "drive",
  "session/fork": "drive",
  "session/rewind": "drive",
  "session/delete": "drive",
  "session/inspectContext": "drive",
  "session/compact": "drive",
  "session/refreshPrompt": "drive",
  "turn/start": "drive",
  "turn/interrupt": "drive",
  "turn/retry": "native",
  "turn/edit": "native",
  "turn/enqueue": "drive",
  "turn/queueRemove": "drive",
  "turn/queuePromote": "drive",
  "turn/queueUpdate": "local",
  "turn/queueRestoreDraft": "local",
} as const satisfies Partial<Record<keyof Methods, "metadata" | "drive" | "native" | "local">>;

export type SessionAction = keyof typeof SESSION_ACTIONS;
export interface SessionActionPolicy {
  readonly native: readonly SessionAction[];
  readonly external: readonly SessionAction[];
  readonly externalRestriction: "local_only" | null;
}

declare module "@sokami/contracts" {
  interface SettingValues {
    "sessions.autoTitle": boolean;
    "sessions.titleModel": ModelId | null;
    "sessions.titleReasoning": ReasoningLevel;
    "sessions.compactionEnabled": boolean;
    "sessions.compactionThreshold": number;
    "sessions.compactionModel": ModelId | null;
    "sessions.compactionReasoning": ReasoningLevel | null;
    "sessions.cacheWarmingEnabled": boolean;
  }

  interface Methods {
    "execution/stop": { params: ExecutionStopRequest; result: ExecutionStopReceipt };
    "execution/getStopReceipt": { params: { operationId: string }; result: { receipt: ExecutionStopReceipt | null } };
    "session/list": {
      params: Record<string, never>;
      result: { sessions: SessionSummary[]; actions: SessionActionPolicy };
    };
    "session/start": {
      params: {
        operationId: string;
        projectId: ProjectId | null;
        modelId: ModelId;
        protocol?: ModelProtocol | null;
        reasoning: ReasoningLevel;
        mode?: PermissionMode;
        input: { text: string; attachments?: UserAttachment[] };
      };
      result: { session: SessionSummary; turnId: TurnId };
    };
    "session/getSendReceipt": {
      params: { operationId: string };
      result: { receipt: SendReceipt | null };
    };
    "session/create": {
      params: {
        projectId: ProjectId | null;
        modelId: ModelId;
        protocol?: ModelProtocol | null;
        reasoning: ReasoningLevel;
        executor?: SessionExecutorRef | null;
      };
      result: { session: SessionSummary };
    };
    "session/setExecutor": {
      params: { sessionId: SessionId; executor: SessionExecutorRef | null };
      result: { session: SessionSummary };
    };
    "session/rename": { params: { sessionId: SessionId; title: string }; result: { session: SessionSummary } };
    "session/updateMeta": {
      params: {
        sessionId: SessionId;
        archived?: boolean;
        pinned?: boolean;
        tags?: string[];
        worktree?: null;
        expectedWorktreeId?: WorktreeId;
      };
      result: { session: SessionSummary };
    };
    "session/exportMarkdown": {
      params: {
        sessionId: SessionId;
        includeThinking?: boolean;
        includeToolOutputs?: boolean;
      };
      result: { markdown: string; suggestedFilename: string };
    };
    "session/setModel": {
      params: { sessionId: SessionId; modelId: ModelId; protocol?: ModelProtocol | null; reasoning: ReasoningLevel };
      result: { session: SessionSummary };
    };
    "session/fork": {
      /** Defaults to the source workspace. Local clients may choose the project root or another session's bound worktree. */
      params: { sessionId: SessionId; turnId: TurnId; cut: ForkCut; workspace?: "project" | SessionId };
      result: { session: SessionSummary };
    };
    /** Appends `session.rewound` keeping `throughTurnId` and removing all subsequent turns. */
    "session/rewind": {
      params: { sessionId: SessionId; throughTurnId: TurnId };
      result: { removedTurnIds: TurnId[]; seq: number };
    };
    "session/prepareDelete": {
      params: { sessionId: SessionId };
      result: { workspace: SessionDeletionPreview | null };
    };
    "session/delete": {
      params: { sessionId: SessionId; workspace?: SessionDeletionChoice };
      result: Record<string, never>;
    };
    "session/subscribe": { params: { sessionId: SessionId; afterSeq?: number }; result: SessionContent };
    "session/readPage": { params: { sessionId: SessionId; cursor: SessionHistoryCursor }; result: SessionContent };
    "session/readWindow": {
      params:
        | { sessionId: SessionId; generation: number; turnId: TurnId; itemId?: ItemId }
        | { sessionId: SessionId; newerCursor: SessionNewerCursor };
      result: SessionWindow;
    };
    "session/readCompaction": {
      params: { sessionId: SessionId; itemId: ItemId; version: number; offset: number };
      result: { chunk: string; nextOffset: number | null };
    };
    "session/readItem": {
      params: { sessionId: SessionId; turnId: TurnId; itemId: ItemId; version: number; offset: number };
      result: { chunk: string; nextOffset: number | null };
    };
    "session/unsubscribe": { params: { sessionId: SessionId }; result: Record<string, never> };
    "session/inspectContext": { params: { sessionId: SessionId }; result: ContextInspection };
    "session/compact": {
      params: { sessionId: SessionId; instructions?: string };
      result: { compaction: CompactionEntry };
    };
    "session/refreshPrompt": {
      params: { sessionId: SessionId };
      result: { revision: string; updated: boolean };
    };
    "turn/start": {
      params: { operationId?: string; sessionId: SessionId; input: { text: string; attachments?: UserAttachment[] } };
      result: { turnId: TurnId };
    };
    "turn/interrupt": { params: { sessionId: SessionId; turnId: TurnId }; result: Record<string, never> };
    "turn/retry": {
      params: { sessionId: SessionId; turnId: TurnId; itemId?: ItemId };
      result: { sessionId: SessionId; turnId: TurnId };
    };
    "turn/edit": {
      params: {
        sessionId: SessionId;
        turnId: TurnId;
        itemId: ItemId;
        input: { text: string; attachments?: UserAttachment[] };
      };
      result: { sessionId: SessionId; turnId: TurnId };
    };
    "turn/enqueue": {
      params: {
        operationId?: string;
        sessionId: SessionId;
        text: string;
        attachments?: UserAttachment[];
        mode: QueueMode;
      };
      result: { message: QueuedMessage };
    };
    "turn/queueList": { params: { sessionId: SessionId }; result: { messages: QueuedMessage[] } };
    "turn/queueUpdate": {
      params: { sessionId: SessionId; messageId: QueuedMessageId; text?: string; mode?: QueueMode };
      result: { message: QueuedMessage };
    };
    "turn/queueRestoreDraft": {
      params: { sessionId: SessionId; messageId: QueuedMessageId; updatedAt: number; expectedRevision: number };
      result: { revision: number };
    };
    "turn/queueRemove": {
      params: { sessionId: SessionId; messageId: QueuedMessageId };
      result: Record<string, never>;
    };
    "turn/queuePromote": {
      params: { sessionId: SessionId; messageId: QueuedMessageId; mode?: QueueMode };
      result: { messages: QueuedMessage[] };
    };
    "draft/get": { params: { target: DraftTarget }; result: DraftRecord };
    "draft/set": {
      params: {
        target: DraftTarget;
        text: string;
        expectedRevision: number;
        attachments?: UserAttachment[];
        quotes?: DraftQuote[];
      };
      result: { revision: number };
    };
  }
  interface Notifications {
    "draft/updated": { sessionId: SessionId; revision: number };
    /** A summary was created or changed: insert or replace by `session.id`. Goes to every connection. */
    "session/updated": { session: SessionSummary };
    "session/removed": { sessionId: SessionId };
    /** Local windows only. Never expose device paths to remote subscribers. */
    "session/workspaceRetained": { sessionId: SessionId; path: string };
    /** Pending steer/queue items changed for a session. */
    "session/queueUpdated": { sessionId: SessionId; messages: QueuedMessage[] };
    /** The hook rejected a message. It remains paused in the queue, separate from any draft. */
    "session/queueBlocked": {
      sessionId: SessionId;
      messageId: QueuedMessageId;
      mode: QueueMode;
      text: string;
      attachments?: UserAttachment[];
      reason: string;
    };
    /** Live dual-metric context usage update pushed after steps or compactions. */
    "session/contextUsage": { sessionId: SessionId; usage: ContextUsageSummary };
    /** Compaction checkpoint started or finished for a subscribed session. */
    "session/compactionUpdated": { sessionId: SessionId; compaction: CompactionEntry };
    /** Switch timeline markers changed for a subscribed session (after model/reasoning/protocol or permission switch). */
    "session/markersUpdated": { resync?: true; sessionId: SessionId; seq: number; markers: SessionMarker[] };
    /** Whole-log session telemetry update pushed after settled steps, tools, or compactions. */
    "session/statsUpdated": { sessionId: SessionId; stats: SessionStats };
    /** In-place message edit or checkpoint rewind removed the session tail starting at `fromTurnId`. */
    "session/rewound": {
      resync?: true;
      sessionId: SessionId;
      seq: number;
      fromTurnId: TurnId;
      removedTurnIds: TurnId[];
      compactions?: CompactionEntry[];
      markers?: SessionMarker[];
      inheritedTurns?: number;
      todos?: SessionTodoState | null;
    };
    /** The five below go to the connections subscribed to the session. `seq` is that of the event they stand for. */
    "turn/started": { sessionId: SessionId; subscriptionCursor?: number; seq: number; turn: Turn };
    "item/started": { sessionId: SessionId; subscriptionCursor?: number; seq: number; turnId: TurnId; item: Item };
    /** Not saved anywhere: `item/completed` carries the whole item. */
    "item/delta": {
      sessionId: SessionId;
      subscriptionCursor?: number;
      turnId: TurnId;
      itemId: ItemId;
      delta: ItemDelta;
    };
    "item/completed": { sessionId: SessionId; subscriptionCursor?: number; seq: number; turnId: TurnId; item: Item };
    "turn/completed": { sessionId: SessionId; subscriptionCursor?: number; seq: number; turn: Turn };
  }
}

/** Opaque revision of the session-owned scratch folder. No desktop paths are exposed to remote clients. */
export interface SessionDeletionPreview {
  version: string;
  files: number;
  directories: number;
  bytes: number;
}

/** Only a local confirmation against this exact snapshot authorizes deleting a populated workspace. */
export type SessionDeletionChoice =
  | { action: "discard"; version: string }
  | { action: "export"; version: string; targetPath: string };

/** `code` values of the `SokamiError` about a session. */
export const SessionErrorCode = {
  notFound: "session.not_found",
  historyStale: "session.history_stale",
  workspaceInUse: "session.workspace_in_use",
  workspaceConfirmationRequired: "session.workspace_confirmation_required",
  workspaceChanged: "session.workspace_changed",
  workspaceExportFailed: "session.workspace_export_failed",
  stopUnconfirmed: "session.stop_unconfirmed",
  compactionEmpty: "session.compaction_empty",
  compactionRunning: "session.compaction_running",
} as const;
export type SessionErrorCode = (typeof SessionErrorCode)[keyof typeof SessionErrorCode];

/** `code` values of the `SokamiError` about a turn. */
export const TurnErrorCode = {
  notFound: "turn.not_found",
  notRunning: "turn.not_running",
  notEnded: "turn.not_ended",
  notLast: "turn.not_last",
  notForkable: "turn.not_forkable",
  notRetryable: "turn.not_retryable",
  notEditable: "turn.not_editable",
  alreadyRunning: "turn.already_running",
  modelUnavailable: "turn.model_unavailable",
  protocolUnsupported: "turn.protocol_unsupported",
  reasoningUnsupported: "turn.reasoning_unsupported",
  imagesUnsupported: "turn.images_unsupported",
  blockedByHook: "turn.blocked_by_hook",
  retryUnsupported: "turn.retry_unsupported",
  executorUnavailable: "turn.executor_unavailable",
} as const;
export type TurnErrorCode = (typeof TurnErrorCode)[keyof typeof TurnErrorCode];

/** `code` values of the `SokamiError` about queued messages. */
export const QueueErrorCode = {
  notFound: "queue.not_found",
  limitExceeded: "queue.limit_exceeded",
} as const;
export type QueueErrorCode = (typeof QueueErrorCode)[keyof typeof QueueErrorCode];

/** Limits the GUI aligns its inputs with, in UTF-16 code units. */
export const SessionLimits = {
  /** `input.text` of `turn/start`, `turn/enqueue` and `text` of `draft/set`. */
  inputTextMaxLength: 1048576,
  /** `title` of `session/rename`. */
  titleMaxLength: 100,
} as const;
export type SessionLimits = typeof SessionLimits;
