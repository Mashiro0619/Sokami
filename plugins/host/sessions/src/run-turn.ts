import { notificationTimeline } from "./timeline.ts";
// Runs turns: accepts a message or retry, drives the multi-step Agent Loop (model -> bounded tool batch ->
// deferred post-batch notices -> compaction -> steer boundary drain -> next step -> turn completion -> queue
// auto-start), handles repeat-tool guards, strict tool-batch ordering, and clean aborts.

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type ItemId,
  type JsonObject,
  type JsonValue,
  type ModelId,
  newId,
  type ProjectId,
  type ResourceId,
  type SessionId,
  SokamiError,
  type TurnId,
} from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type {
  AssistantOutput,
  CacheRetention,
  ModelImagePart,
  ModelRequest,
  ModelStreamEvent,
  ModelToolDefinition,
  ToolCallBlock,
} from "@sokami/host-models/protocol";
import type { PromptService } from "@sokami/host-prompts";
import type { ResourceService } from "@sokami/host-resources";
import type { RpcService } from "@sokami/host-rpc";
import type { ToolExecutionContext, ToolResult, ToolScopeContext, ToolService } from "@sokami/host-tools";
import {
  DEFAULT_IMAGE_HIGH_WATER_BYTES,
  DEFAULT_IMAGE_LOW_WATER_BYTES,
  extractValidSessionMentionIds,
  formatSystemReminder,
  formatUserTextWithAttachments,
  type HistoryHydration,
  historyProjection,
  lastDeclaredTools,
  latestSystemSnapshot,
  resolveSessionCacheKey,
  stepRequest,
} from "./build-request.ts";
import {
  detectCacheBreak,
  fingerprintModelRequest,
  promptTokensOf,
  type RequestCacheFingerprint,
  type SettledStepFingerprint,
} from "./cache-diagnostics.ts";
import { createCacheWarmer } from "./cache-warming.ts";
import { type PrecomputedCompaction, precomputeWarmCompaction, runSessionCompaction } from "./compaction.ts";
import {
  activeWindowBoundarySeq,
  estimateAnchoredInput,
  estimateImageTokens,
  estimateMessageTokens,
  estimateProjectedInput,
  extractLoadedRulePaths,
  inspectSessionContext,
  nativeToolTimeline,
} from "./context-inspector.ts";
import type { EventOf, SessionEvent, StepSnapshot } from "./events.ts";
import {
  collectSupersededTurns,
  completedAssistantItem,
  completedToolCallItem,
  completedTurn,
  foldContent,
  projectActiveEvents,
  type SummaryState,
  sessionTopic,
  startedAssistantItem,
  startedToolCallItem,
  startedTurn,
  userMessageItem,
} from "./fold-events.ts";
import { findLatestBalancedPrefixSeq } from "./fork.ts";
import { notifyHistoryItem } from "./history.ts";
import {
  type AssistantMessageItem,
  type CacheBreakDiagnostic,
  type InterruptReason,
  type ItemDelta,
  type QueuedMessage,
  QueueErrorCode,
  SessionErrorCode,
  type SessionSummary,
  type ToolCallItem,
  type Turn,
  TurnErrorCode,
  type UserAttachment,
  type UserMessageActor,
  type UserMessageDelivery,
} from "./protocol.ts";
import { hasSessionStatsActivity } from "./stats.ts";
import { queuedMessageMatchesVersion, queuedMessageVersionKey, type SessionStore } from "./store.ts";
import { localDate, renderSystemPrompt, SYSTEM_PROMPT_VERSION } from "./system-prompt.ts";

/** Consecutive identical or 2-cycle alternating `(toolName, canonicalArgs)` counts that inject an advisory reminder. */
const REPEAT_TOOL_THRESHOLDS = new Set([3, 5, 8]);
/** Read-only polling tools that legitimately repeat with identical arguments while waiting on background work. */
const REPEAT_POLLING_EXEMPT_TOOLS = new Set(["shell_status", "shell_wait", "wait_agents"]);

export interface RepeatToolTracker {
  lastKey: string;
  consecutive: number;
  recentKeys: string[];
  altCycleCount: number;
}

export function createRepeatToolTracker(): RepeatToolTracker {
  return { lastKey: "", consecutive: 0, recentKeys: [], altCycleCount: 0 };
}

export function resetRepeatToolTracker(tracker: RepeatToolTracker): void {
  tracker.lastKey = "";
  tracker.consecutive = 0;
  tracker.recentKeys.length = 0;
  tracker.altCycleCount = 0;
}

/**
 * Updates `tracker` for one completed tool call and returns an advisory reminder when the model enters
 * either a consecutive identical-call loop (`A, A, A`) or an alternating 2-cycle doom loop (`A, B, A, B, A, B`).
 * Exempts passive polling tools (`shell_status`, `shell_wait`, `wait_agents`).
 */
export function recordRepeatToolCall(tracker: RepeatToolTracker, toolName: string, callKey: string): string | null {
  if (REPEAT_POLLING_EXEMPT_TOOLS.has(toolName)) return null;
  if (callKey === tracker.lastKey) {
    tracker.consecutive += 1;
    tracker.altCycleCount = 0;
    tracker.recentKeys.push(callKey);
    if (tracker.recentKeys.length > 16) tracker.recentKeys.shift();
    if (REPEAT_TOOL_THRESHOLDS.has(tracker.consecutive)) {
      return `You have called "${toolName}" with identical arguments ${tracker.consecutive} times in a row. Stop repeating the same call; change your approach or explain what is blocking progress to the user.`;
    }
    return null;
  }

  tracker.lastKey = callKey;
  tracker.consecutive = 1;
  tracker.recentKeys.push(callKey);
  if (tracker.recentKeys.length > 16) tracker.recentKeys.shift();

  // Detect A-B-A-B alternating 2-cycle loops (each full A->B pair increments `altCycleCount`).
  const len = tracker.recentKeys.length;
  if (len >= 4) {
    const a = tracker.recentKeys[len - 2];
    const b = tracker.recentKeys[len - 1];
    if (a !== undefined && b !== undefined && a !== b) {
      let pairs = 0;
      for (let i = len - 2; i >= 0; i -= 2) {
        if (tracker.recentKeys[i] === a && tracker.recentKeys[i + 1] === b) pairs += 1;
        else break;
      }
      tracker.altCycleCount = pairs;
      if (REPEAT_TOOL_THRESHOLDS.has(pairs)) {
        return `You are repeating an alternating 2-step tool loop (${pairs} cycles ending in "${toolName}"). Break the cycle, try a different strategy, or ask the user for clarification.`;
      }
    } else {
      tracker.altCycleCount = 0;
    }
  } else {
    tracker.altCycleCount = 0;
  }
  return null;
}
const MAX_CONCURRENT_SHARED_TOOLS = 8;
const TOOL_DELTA_THROTTLE_MS = 50;
const MAX_TOOL_PREVIEW_CHARS = 8192;
const MODEL_IMAGE_MAX_DIM = 1568;
const MODEL_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const SESSION_SNAPSHOT_BUDGET = 8000;

export interface CompactionConfig {
  enabled: boolean;
  threshold: number;
  compactionModelId: ModelId | null;
  compactionReasoning?: import("@sokami/host-models/protocol").ReasoningLevel | null;
}

interface IncomingUser {
  readonly itemId: ItemId;
  readonly text: string;
}

interface BootstrapEntry {
  source: string;
  text: string;
  auxiliary?: boolean;
}

/** Contributor that injects a budgeted, immutable `context.message` per active context window (or when changed if `refreshWhenChanged` is true). */
export interface SessionContextSource {
  readonly id: string;
  /** Optional, independently rediscoverable content. Omitted as a whole if the active window cannot fit it. */
  readonly auxiliary?: boolean;
  readonly order?: number;
  /** When true, re-evaluates on every turn and appends a new `context.message` only when the trimmed output changed. */
  readonly refreshWhenChanged?: boolean;
  collect(ctx: {
    sessionId: SessionId;
    projectId: ProjectId | null;
    cwd: string;
    events: readonly SessionEvent[];
    /** Submitted message, before its turn-start transaction. Real events remain committed history only. */
    incomingUser?: IncomingUser;
  }): string | null;
}

/** Optional gate awaited before a clean completion turn ends (e.g. sync `Stop` lifecycle hook). */
export type StopGateHook = (info: {
  sessionId: SessionId;
  turnId: TurnId;
  cwd: string;
  projectId: ProjectId | null;
  stopHookActive: boolean;
  signal: AbortSignal;
}) => Promise<{ block: boolean; reason?: string; source?: string } | undefined>;

export interface TurnRunnerOptions {
  store: SessionStore;
  models: Pick<ModelService, "getModel" | "getProvider" | "resolveProtocols" | "resolveEffectiveBaseUrl" | "stream">;
  rpc: Pick<RpcService, "notify" | "notifyTopic">;
  /** Optional Host tool registry; when absent or empty, turns run as plain text conversations. */
  getTools?: () =>
    | (Pick<ToolService, "get" | "listModelDefinitions" | "execute"> &
        Partial<Pick<ToolService, "getForSession" | "resolveModelDefinitions">>)
    | undefined;
  /** Optional 3-layer prompt & AGENTS.md discovery service. */
  getPrompts?: () =>
    | (Pick<
        PromptService,
        | "resolveSlot"
        | "renderSystem"
        | "resolveToolDescriptionOverrides"
        | "discoverRootRules"
        | "discoverNestedRules"
        | "formatRules"
      > &
        Partial<Pick<PromptService, "renderEnvironment">>)
    | undefined;
  /** Optional resources store for lazy per-model image downscaling, session attachment, and blob path hints. */
  getResources?: () =>
    | Pick<ResourceService, "ensureImageVariant" | "imageVariantBytes" | "getBlobPath" | "attachToSession">
    | undefined;
  /** Optional dynamic compaction configuration sourced from `ctx.settings`. */
  getCompactionConfig?: () => CompactionConfig;
  /** Optional reader returning the session's active permission mode for `step.started` auditing. */
  getPermissionMode?: (sessionId: SessionId) => string | undefined;
  /** Optional guard reporting whether a manual compaction is currently active on `sessionId`. */
  isCompacting?: (sessionId: SessionId) => boolean;
  /** Optional pluggable context sources (skills catalog, memory index, deferred MCP catalog, etc.). */
  getContextSources?: () => readonly SessionContextSource[];
  recordAuxiliaryUsage?: (sessionId: SessionId, body: EventOf<"session.auxiliary_usage">["body"]) => void;
  /** Optional stop-gate hooks evaluated right before a clean completion finish (e.g. `Stop` hooks). */
  getStopGates?: () => readonly StopGateHook[];
  /** Optional async `UserPromptSubmit` hook evaluator applied to mid-turn Steer and auto-started Queue messages. */
  evaluateBeforeUserMessage?: (info: {
    sessionId: SessionId;
    text: string;
    signal?: AbortSignal;
  }) => Promise<{ blockReason?: string; extraContexts: Array<{ source: string; text: string }> }>;
  /** Optional callback used to auto-start the next queued turn (running `UserPromptSubmit` hooks when registered). */
  startQueuedTurn?: (sessionId: SessionId, queued: QueuedMessage) => void;
  /** Optional callback fired synchronously when a turn starts. */
  onTurnStarted?: (info: { sessionId: SessionId; turnId: TurnId; cwd: string; projectId: ProjectId | null }) => void;
  /** Optional async callback awaited right before `turn.completed` commits and queued turns auto-start. */
  onTurnFinishing?: (info: {
    sessionId: SessionId;
    turnId: TurnId;
    cwd: string;
    projectId: ProjectId | null;
    status: "completed" | "interrupted" | "failed";
  }) => Promise<void> | void;
  /** Optional callback fired after `turn.completed` commits and notifications are sent. */
  onTurnCompleted?: (info: {
    sessionId: SessionId;
    turnId: TurnId;
    cwd: string;
    projectId: ProjectId | null;
    status: "completed" | "interrupted" | "failed";
    summary: SummaryState;
    hasQueuedMessages?: boolean;
  }) => void;
  /** Optional async hook awaited right before auto-compaction runs (`PreCompact`). */
  onPreCompact?: (info: {
    sessionId: SessionId;
    cwd: string;
    projectId: ProjectId | null;
    trigger: "threshold" | "overflow";
    signal?: AbortSignal;
  }) => Promise<void> | void;
  /** Optional callback fired when a tool batch modifies files or runs a shell command inside a workspace. */
  onWorkspaceMutated?: (projectId: ProjectId | null, sessionId?: SessionId) => void;
  /** Optional Sokami data directory root (used for no-project session workspaces `<dataDir>/workspaces/<sessionId>`). */
  dataDir?: () => string | undefined;
  /** The name and path of the session's project when it is on the register. */
  project(summary: SummaryState): { name: string; path: string } | null;
  summaryOf(summary: SummaryState): SessionSummary;
  now(): number;
  /** Hard upper bound on model steps within a single turn before stopping cleanly (default 200, F-P1-13). */
  maxStepsPerTurn?: number;
  /** The operating system as the system prompt names it. */
  os(): string;
  /** Optional callback reading whether opt-in adaptive idle cache warming is enabled (`false` by default). */
  isCacheWarmingEnabled?: () => boolean;
  /** Optional informational logger for prompt-cache diagnostics & warming telemetry. */
  info?: (message: string, fields: Record<string, unknown>) => void;
  error(message: string, fields: Record<string, unknown>): void;
  /** A turn ended as `completed`; called in the same synchronous step, after its notifications. */
  onCompleted(sessionId: SessionId, step: StepSnapshot): void;
}

/** The turns that are running, one per session at most. */
/** In-process delivery hooks never reach the model or the wire. onPersist must only write through the current transaction. */
export interface PendingContext {
  source: string;
  text: string;
  isPending?(): boolean;
  onPersist?(): void;
}

export interface TurnRunner {
  /** Reject invalid model or attachment selections before a replay creates a child session. */
  validateReplay(sessionId: SessionId, attachments?: readonly UserAttachment[]): void;
  start(
    sessionId: SessionId,
    input:
      | {
          acceptedAt?: number;
          text: string;
          attachments?: UserAttachment[];
          delivery?: UserMessageDelivery;
          actor?: UserMessageActor;
          extraContexts?: ReadonlyArray<{ source: string; text: string }>;
          onTurnPersist?: (id: TurnId) => void;
          consumeQueued?: QueuedMessage;
        }
      | { systemContexts: readonly PendingContext[] }
      | { retryOf: TurnId; extraContexts?: ReadonlyArray<{ source: string; text: string }> },
  ): TurnId;
  /** Rewinds the session in-place keeping `throughTurnId` and removing all subsequent turns via `session.rewound`. */
  rewindAfter(
    sessionId: SessionId,
    throughTurnId: TurnId,
    onCommit?: () => void,
  ): { removedTurnIds: TurnId[]; seq: number };
  interrupt(sessionId: SessionId, turnId: TurnId): Promise<void>;
  stop(sessionId: SessionId, reason?: "user" | "schedule_timeout"): Promise<void>;
  has(sessionId: SessionId): boolean;
  /** Returns IDs of all sessions with an active native turn (O(active turns), no SQLite scan). */
  runningIds(): readonly SessionId[];
  /** Queues a post-batch/post-step event writer while a step stream or tool batch is in flight; returns `true` if queued. */
  enqueuePostBatch(sessionId: SessionId, fn: () => void): boolean;
  /**
   * Buffers a system/subagent continuation context for delivery after the current step's `assistant.message`
   * (and forces a continuation step if the model was ending with text-only output). Returns `false` if unavailable.
   */
  enqueuePostStepContext(sessionId: SessionId, ctx: PendingContext): boolean;
  /** Signals passive waiting tools (`wait_agents`, `shell_wait`) in the active turn to yield early for a mid-turn Steer. */
  notifySteer(sessionId: SessionId): void;
  /** All live in-memory running items of the session's active turn (assistant message & running tool calls). */
  running(
    sessionId: SessionId,
  ): { turnId: TurnId; item: AssistantMessageItem; items: (AssistantMessageItem | ToolCallItem)[] } | undefined;
  /** Cancels pending idle cache-warming timers, background pre-compaction, and prefix fingerprints for `sessionId`. */
  clearCacheState(sessionId: SessionId): void;
  /** Disposes all armed idle cache-warming timers & pinned request snapshots (e.g. when warming setting turns off). */
  disposeCacheWarmer(): void;
  shutdown(): Promise<void>;
}

export { sessionTopic };

/** Hydrates session image resources into base64 `ModelImagePart`s within the model dimension/byte budget. */
export async function hydrateResourceImages(
  resources:
    | {
        imageVariantBytes: ResourceService["imageVariantBytes"];
        ensureImageVariant: (
          id: ResourceId,
          opts: { maxDimension: number; maxBytes: number },
        ) => Promise<{ mimeType: string; buffer: Uint8Array }>;
      }
    | undefined,
  imageIds: readonly ResourceId[],
  signal?: AbortSignal,
  onError?: (id: ResourceId, error: unknown) => void,
  required: ReadonlySet<ResourceId> = new Set(),
): Promise<Map<ResourceId, ModelImagePart>> {
  const imageParts = new Map<ResourceId, ModelImagePart>();
  if (resources === undefined || imageIds.length === 0) return imageParts;
  const limits = { maxDimension: MODEL_IMAGE_MAX_DIM, maxBytes: MODEL_IMAGE_MAX_BYTES };
  // Decode the latest input first. Unknown variant sizes are bounded by maxBytes until the first resize.
  const chosen = new Set<ResourceId>();
  const sizes: number[] = [];
  let total = 0,
    first = 0;
  for (const id of imageIds) {
    if (signal?.aborted) return imageParts;
    const bytes = resources.imageVariantBytes(id, limits) ?? limits.maxBytes;
    const encoded = 4 * Math.ceil(bytes / 3);
    sizes.push(encoded);
    total += encoded;
    if (total > DEFAULT_IMAGE_HIGH_WATER_BYTES) {
      while (total > DEFAULT_IMAGE_LOW_WATER_BYTES && first < sizes.length) total -= sizes[first++] ?? 0;
    }
  }
  for (const id of required) chosen.add(id);
  for (let i = imageIds.length - 1; i >= first; i--) {
    const id = imageIds[i];
    if (id) chosen.add(id);
  }
  let used = 0;
  for (const id of chosen) {
    if (signal?.aborted) break;
    try {
      const variant = await resources.ensureImageVariant(id, limits);
      if (signal?.aborted) break;
      used += 4 * Math.ceil(variant.buffer.byteLength / 3);
      if (used > DEFAULT_IMAGE_HIGH_WATER_BYTES) break;
      imageParts.set(id, {
        type: "image",
        mimeType: variant.mimeType,
        data: Buffer.from(variant.buffer.buffer, variant.buffer.byteOffset, variant.buffer.byteLength).toString(
          "base64",
        ),
      });
    } catch (error) {
      if (!onError) throw error;
      onError(id, error);
    }
  }
  return imageParts;
}

interface RunningTurn {
  acceptedAt: number;
  preparingAt: number;
  dispatchedAt?: number | undefined;
  firstText: boolean;
  preflightCompactionStep?: StepSnapshot["stepId"];
  sessionId: SessionId;
  turn: Turn;
  step: StepSnapshot;
  /** The assistant message of the current step; its blocks grow with the stream. */
  item: AssistantMessageItem;
  /** Running tool call items for the current step, keyed by itemId (rehydrated on session/subscribe). */
  runningTools: Map<string, ToolCallItem>;
  /** True while consuming a model stream between `step.started` and `assistant.message`. */
  inStreamingStep: boolean;
  /** True while tool calls of the current step are executing; buffers context/plan events until all tool.results commit. */
  inToolBatch: boolean;
  /** True once the turn has entered `finishTurn` and can no longer accept in-turn continuation contexts. */
  finishing: boolean;
  /** Post-batch / post-step callbacks flushed immediately after `assistant.message` or the final `tool.result`. */
  postBatchQueue: Array<() => void>;
  /** Buffered system/subagent continuation contexts committed after threshold compaction before next step. */
  pendingContinuationContexts: PendingContext[];
  controller: AbortController;
  /** Per-step abort controller allowing mid-turn `steer` to preempt an in-flight LLM step without ending the turn. */
  stepController: AbortController;
  /** True when the active streaming step was preempted by a mid-turn `steer` message. */
  steerPreempted: boolean;
  /** Per-step cooperative yield signal fired when a user `steer` message enters the queue mid-turn. */
  steerController: AbortController;
  interruptReason?: Exclude<InterruptReason, "host_restarted">;
  /** Pending terminal commit when a save failed and needs a retry on interrupt/shutdown. */
  pendingSave?: (() => void) | undefined;
  /** Ensures `onTurnFinishing` runs at most once even if `save()` is retried. */
  finishingRan: boolean;
  /** Workspace root resolved for this turn. */
  cwd: string;
  projectId: ProjectId | null;
  /** Fingerprint & payload snapshot of the currently streaming step for Cache-Break attribution and idle warming. */
  pendingFingerprint?: RequestCacheFingerprint | undefined;
  pendingRequest?: ModelRequest | undefined;
  pendingCacheRetention?: CacheRetention | undefined;
  /** Last Cache-Break attribution computed when the current step's stream settled (consumed on `assistant.message` write). */
  stepCacheBreak?: CacheBreakDiagnostic | undefined;
  /** Prompt token count of the most recently settled step in this turn (for idle cache warming arming). */
  lastSettledPromptTokens?: number | undefined;
  ended: Promise<void>;
  settle: { resolve(): void; reject(error: unknown): void };
}

/** Shared by checkpoint preflight and commit. The server alone selects the entire active suffix. */
export function planRewind(sessionId: SessionId, throughTurnId: TurnId, rawEvents: SessionEvent[]) {
  const activeEvents = projectActiveEvents(rawEvents);
  const superseded = collectSupersededTurns(activeEvents);
  const targetStart = activeEvents.find((evt) => evt.type === "turn.started" && evt.turnId === throughTurnId);
  if (targetStart === undefined) {
    throw turnError(TurnErrorCode.notFound, "the session has no such turn", {
      sessionId,
      turnId: throughTurnId,
    });
  }
  if (superseded.has(throughTurnId)) {
    throw turnError(TurnErrorCode.notEditable, "cannot rewind to a superseded turn", {
      sessionId,
      turnId: throughTurnId,
    });
  }
  const targetEnd = activeEvents.find((evt) => evt.type === "turn.completed" && evt.turnId === throughTurnId);
  if (targetEnd === undefined) {
    throw turnError(TurnErrorCode.alreadyRunning, "cannot rewind to an unfinished turn", {
      sessionId,
      turnId: throughTurnId,
    });
  }
  const removedTurnIds: TurnId[] = [];
  let firstRemovedSeq = -1;
  for (const evt of activeEvents) {
    if (evt.type === "turn.started" && evt.seq > targetEnd.seq) {
      if (firstRemovedSeq === -1) firstRemovedSeq = evt.seq;
      removedTurnIds.push(evt.turnId);
    }
  }
  const firstRemovedTurnId = removedTurnIds[0];
  if (firstRemovedTurnId === undefined || firstRemovedSeq === -1) {
    throw turnError(TurnErrorCode.notEditable, "there are no subsequent turns to rewind", {
      sessionId,
      turnId: throughTurnId,
    });
  }
  const boundarySeq = activeWindowBoundarySeq(activeEvents);
  if (firstRemovedSeq <= boundarySeq) {
    throw turnError(TurnErrorCode.notEditable, "cannot rewind across a compaction or plan reset boundary", {
      sessionId,
      turnId: throughTurnId,
    });
  }
  // F-P1-93: Dual-class rewind boundary guard:
  // 1) Non-metadata window resets (`compaction.completed`, `plan.adopted(clearContext)`) must NEVER be sliced off by `keepThroughSeq` (`targetEnd.seq < evt.seq`).
  // 2) Metadata fork markers (`session.forked`) sit right after the last inherited turn, so post-fork turns MAY rewind to the fork baseline;
  //    only removing inherited pre-fork turns (`firstRemovedSeq < evt.seq`) is blocked so `SessionContent.forkedFrom.turnId` never dangles.
  for (const evt of activeEvents) {
    if (
      (evt.type === "compaction.completed" && evt.body.status === "completed") ||
      (evt.type === "plan.adopted" && evt.body.clearContext)
    ) {
      if (targetEnd.seq < evt.seq) {
        throw turnError(TurnErrorCode.notEditable, "cannot rewind across a compaction or plan reset boundary", {
          sessionId,
          turnId: throughTurnId,
        });
      }
    } else if (evt.type === "session.forked") {
      if (firstRemovedSeq < evt.seq) {
        throw turnError(
          TurnErrorCode.notEditable,
          "cannot rewind into turns inherited before this session was forked",
          {
            sessionId,
            turnId: throughTurnId,
          },
        );
      }
    }
  }
  return { removedTurnIds, firstRemovedTurnId, keepThroughSeq: targetEnd.seq };
}

function stableJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function canonicalCallKey(name: string, args: JsonObject): string {
  return `${name}:${stableJson(args)}`;
}

function toolsEqual(a: readonly ModelToolDefinition[] | undefined, b: readonly ModelToolDefinition[]): boolean {
  if (a === undefined) return b.length === 0;
  if (a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Returns active un-rewound events excluding turns superseded by `turn.started.retryOf`. */
function activeNonSupersededEvents(events: readonly SessionEvent[]): SessionEvent[] {
  const active = projectActiveEvents(events);
  const superseded = new Set<TurnId>();
  for (const evt of active) {
    if (evt.type === "turn.started" && evt.body.retryOf !== undefined) {
      superseded.add(evt.body.retryOf);
    }
  }
  return superseded.size === 0 ? active : active.filter((evt) => evt.turnId === null || !superseded.has(evt.turnId));
}

/** Parses `- Key: Value` lines from full or incremental `environment` context messages in the active window. */
function foldEnvironmentEntries(events: readonly SessionEvent[]): {
  hasFullBaseline: boolean;
  map: Map<string, string>;
} {
  const live = activeNonSupersededEvents(events);
  const boundarySeq = activeWindowBoundarySeq(live);
  const map = new Map<string, string>();
  let hasFullBaseline = false;
  for (const evt of live) {
    if (evt.seq <= boundarySeq || evt.type !== "context.message" || evt.body.source !== "environment") continue;
    const trimmedText = evt.body.text.trim();
    if (!trimmedText.startsWith("Environment updated:")) {
      hasFullBaseline = true;
      map.clear();
    }
    for (const line of trimmedText.split(/\r?\n/)) {
      const m = /^- ([^:]+):\s*(.*)$/.exec(line);
      if (m?.[1] === undefined) continue;
      const val = m[2] ?? "";
      if (val === "(removed)") map.delete(m[1]);
      else map.set(m[1], val);
    }
  }
  return { hasFullBaseline, map };
}

/** Returns a full `environment` block on first emit in the active window, a minimal delta on later drift, or `undefined` when unchanged. */
function computeEnvironmentContextUpdate(events: readonly SessionEvent[], nextRendered: string): string | undefined {
  const trimmed = nextRendered.trim();
  if (trimmed === "") return undefined;
  const { hasFullBaseline, map: prevMap } = foldEnvironmentEntries(events);
  if (!hasFullBaseline) return trimmed;
  const nextMap = new Map<string, string>();
  for (const line of trimmed.split(/\r?\n/)) {
    const m = /^- ([^:]+):\s*(.*)$/.exec(line);
    if (m?.[1] !== undefined) nextMap.set(m[1], m[2] ?? "");
  }
  const changes: string[] = [];
  for (const [key, value] of nextMap) {
    if (prevMap.get(key) !== value) changes.push(`- ${key}: ${value}`);
  }
  for (const key of prevMap.keys()) {
    if (!nextMap.has(key)) changes.push(`- ${key}: (removed)`);
  }
  return changes.length === 0 ? undefined : `Environment updated:\n${changes.join("\n")}`;
}

/** Builds a merged `tool:<name>` description map keeping previously declared descriptions locked inside the active window. */
function lockToolDescriptionOverrides(
  prevDeclared: readonly ModelToolDefinition[] | undefined,
  liveOverrides: ReadonlyMap<string, string> | undefined,
): ReadonlyMap<string, string> | undefined {
  if (prevDeclared === undefined || prevDeclared.length === 0) return liveOverrides;
  const locked = new Map<string, string>(liveOverrides ?? []);
  for (const tool of prevDeclared) {
    locked.set(tool.name, tool.description);
  }
  return locked;
}

function normalizeRulePathKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/** Creates the turn runner. Nothing runs yet. */
export function createTurnRunner(options: TurnRunnerOptions): TurnRunner {
  const { store, models, rpc, summaryOf, now } = options;
  const turns = new Map<SessionId, RunningTurn>();

  const lastStepFingerprints = new Map<SessionId, SettledStepFingerprint>();
  interface PrecompactionSlot {
    upToSeq: number;
    expiresAt: number;
    controller: AbortController;
    promise: Promise<PrecomputedCompaction | null>;
    result?: PrecomputedCompaction | null;
  }
  const PRECOMPACT_LEAD_RATIO = 0.12;
  const PRECOMPACT_MIN_TOKENS = 16_000;
  const PRECOMPACT_TTL_MS = 240_000;
  const precomputedCompactions = new Map<SessionId, PrecompactionSlot>();
  const inflightPrecompactions = new Set<Promise<unknown>>();

  const logDiscardedPrecompaction = (sessionId: SessionId, slot: PrecompactionSlot, reason: string): void => {
    const usage = slot.result?.usage;
    if (usage !== undefined) {
      options.info?.("discarded warm pre-compaction usage", {
        sessionId,
        reason,
        upToSeq: slot.upToSeq,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
      });
    }
  };

  const cancelPrecompaction = (sessionId: SessionId, reason = "cancelled"): void => {
    const existing = precomputedCompactions.get(sessionId);
    if (existing === undefined) return;
    if (!existing.controller.signal.aborted) existing.controller.abort();
    logDiscardedPrecompaction(sessionId, existing, reason);
    precomputedCompactions.delete(sessionId);
  };

  const resolveEffectiveCacheRetention = (modelId: ModelRequest["modelId"]): CacheRetention => {
    const m = models.getModel(modelId);
    if (m === undefined) return "short";
    if (m.cacheRetention !== null) return m.cacheRetention;
    return models.getProvider(m.providerId)?.cacheRetention ?? "short";
  };

  const cacheWarmer = createCacheWarmer({
    recordUsage: (sessionId, usage) => options.recordAuxiliaryUsage?.(sessionId, { source: "cache_warming", usage }),
    isEnabled: () => options.isCacheWarmingEnabled?.() === true,
    getCurrentCacheRetention: (_sid, req) => resolveEffectiveCacheRetention(req.modelId),
    stream: (req, signal) => models.stream(req, signal),
    onPing: (info) => {
      options.info?.("prompt cache warming ping", info);
    },
  });

  const clearCacheState = (sessionId: SessionId): void => {
    cacheWarmer.cancel(sessionId);
    cancelPrecompaction(sessionId, "state_cleared");
    lastStepFingerprints.delete(sessionId);
  };

  const recordDispatchedRequest = (entry: RunningTurn, request: ModelRequest): void => {
    const retention = resolveEffectiveCacheRetention(request.modelId);
    entry.pendingRequest = request;
    entry.pendingCacheRetention = retention;
    entry.pendingFingerprint = fingerprintModelRequest(request, {
      cacheRetention: retention,
      timestamp: now(),
      nativeToolTimeline: nativeToolTimeline(models, request.modelId, request.protocol),
    });
    entry.stepCacheBreak = undefined;
  };

  const consumeStepCacheBreak = (entry: RunningTurn): CacheBreakDiagnostic | undefined => {
    const value = entry.stepCacheBreak;
    entry.stepCacheBreak = undefined;
    return value;
  };

  const evaluateStepCacheBreak = (entry: RunningTurn, output: AssistantOutput): void => {
    const fp = entry.pendingFingerprint;
    entry.pendingFingerprint = undefined;
    if (fp === undefined || output.usage === undefined) return;
    const promptTokens = promptTokensOf(output.usage);
    if (promptTokens <= 0) return;
    entry.lastSettledPromptTokens = promptTokens;
    const prev = lastStepFingerprints.get(entry.sessionId);
    if (prev !== undefined) {
      const diagnostic = detectCacheBreak(prev, fp, output.usage);
      if (diagnostic !== undefined) {
        entry.stepCacheBreak = diagnostic;
        options.info?.("prompt cache break detected", {
          sessionId: entry.sessionId,
          stepId: entry.step.stepId,
          ...diagnostic,
        });
      }
    }
    lastStepFingerprints.set(entry.sessionId, { ...fp, promptTokens });
  };

  const maybeScheduleWarmPrecompaction = (sessionId: SessionId): void => {
    try {
      const cfg = options.getCompactionConfig?.() ?? { enabled: true, threshold: 0.8, compactionModelId: null };
      if (!cfg.enabled || cfg.compactionModelId !== null) return;
      if (options.isCompacting?.(sessionId)) return;
      const summary = store.summary(sessionId);
      if (summary === undefined || summary.kind === "subagent") return;
      const model = models.getModel(summary.modelId);
      if (model === undefined) return;
      const events = store.events(sessionId);
      const { cwd } = resolveWorkspaceDir(sessionId, summary);
      const prompts = options.getPrompts?.();
      const resources = options.getResources?.();
      const resolveBlobPath = resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;
      const overrides = prompts?.resolveToolDescriptionOverrides(summary.projectId);
      const currentTools = resolveSessionTools(sessionId, summary, cwd, overrides);
      const proj = effectiveProject(summary);
      const locked = latestSystemSnapshot(events);
      const fallbackSys =
        locked?.content ??
        (prompts !== undefined
          ? prompts.renderSystem(summary.projectId).content
          : renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
              date: localDate(now()),
              os: options.os(),
              project: proj,
            }));
      const inspection = inspectSessionContext({
        nativeTimeline: nativeToolTimeline(models, summary.modelId, summary.protocol),
        events,
        contextWindow: model.contextWindow,
        currentSystemPrompt: fallbackSys,
        currentSystemRevision: null,
        currentTools,
        ruleBaseRoot: cwd,
        ...(resolveBlobPath === undefined ? {} : { resolveBlobPath }),
      });
      const warmStartRatio = Math.max(0.45, cfg.threshold - PRECOMPACT_LEAD_RATIO);
      if (
        inspection.usage.totalTokens < PRECOMPACT_MIN_TOKENS ||
        inspection.usage.ratio < warmStartRatio ||
        inspection.usage.ratio >= cfg.threshold
      ) {
        return;
      }
      const balanced = findLatestBalancedPrefixSeq(events);
      if (balanced.throughSeq <= activeWindowBoundarySeq(events)) return;
      const existing = precomputedCompactions.get(sessionId);
      const currentTime = now();
      if (existing !== undefined && existing.expiresAt > currentTime && existing.upToSeq >= balanced.throughSeq) {
        return;
      }
      cancelPrecompaction(sessionId);
      const controller = new AbortController();
      const slot: PrecompactionSlot = {
        upToSeq: balanced.throughSeq,
        expiresAt: currentTime + PRECOMPACT_TTL_MS,
        controller,
        promise: Promise.resolve(null),
      };
      const task = precomputeWarmCompaction(
        {
          store,
          models,
          now,
          getCompactionPrompt: (pid) => prompts?.resolveSlot("compaction", pid).content ?? "",
          getFallbackSystemPrompt: (evts) => latestSystemSnapshot(evts)?.content ?? fallbackSys,
          getTools: () => currentTools,
          ...(resolveBlobPath === undefined ? {} : { resolveBlobPath }),
          hydrateImages: (imageIds, signal) => hydrateImageMap(imageIds, signal),
        },
        {
          sessionId,
          upToSeq: balanced.throughSeq,
          ...(options.recordAuxiliaryUsage
            ? { recordUsage: (usage) => options.recordAuxiliaryUsage?.(sessionId, { source: "precompaction", usage }) }
            : {}),
          ...(cfg.compactionReasoning === undefined ? {} : { compactionReasoning: cfg.compactionReasoning }),
          cacheKey: resolveSessionCacheKey(sessionId, store),
          signal: controller.signal,
        },
      )
        .then((res) => {
          slot.result = res;
          if (res === null && precomputedCompactions.get(sessionId) === slot) {
            precomputedCompactions.delete(sessionId);
          }
          return res;
        })
        .catch(() => {
          slot.result = null;
          if (precomputedCompactions.get(sessionId) === slot) {
            precomputedCompactions.delete(sessionId);
          }
          return null;
        })
        .finally(() => {
          inflightPrecompactions.delete(task);
        });
      inflightPrecompactions.add(task);
      slot.promise = task;
      precomputedCompactions.set(sessionId, slot);
    } catch (error) {
      options.info?.("warm pre-compaction scheduling skipped after error", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  function resolveStepConfig(sessionId: SessionId, summary: SummaryState) {
    const model = models.getModel(summary.modelId);
    const provider = model === undefined ? undefined : models.getProvider(model.providerId);
    if (model === undefined || provider === undefined) {
      throw turnError(TurnErrorCode.modelUnavailable, "the session's model or its provider no longer exists", {
        sessionId,
        modelId: summary.modelId,
      });
    }
    const { supported, defaultProtocol } = models.resolveProtocols(provider.protocol, model);
    if (summary.protocol !== null && !supported.includes(summary.protocol)) {
      throw turnError(TurnErrorCode.protocolUnsupported, "the model does not have this wire protocol enabled", {
        sessionId,
        modelId: summary.modelId,
        protocol: summary.protocol,
      });
    }
    const effective = models.resolveEffectiveBaseUrl(provider, model, summary.protocol ?? defaultProtocol);
    const { reasoning } = summary;
    if (reasoning !== "off" && !model.reasoningLevels.includes(reasoning)) {
      throw turnError(TurnErrorCode.reasoningUnsupported, "the model does not have this reasoning level", {
        sessionId,
        modelId: summary.modelId,
        reasoning,
      });
    }
    return { model, provider, effective, reasoning };
  }

  function effectiveProject(summary: SummaryState): { name: string; path: string } | null {
    const base = options.project(summary);
    if (base !== null && summary.worktree !== null && summary.worktree.path !== "") {
      return { name: base.name, path: summary.worktree.path };
    }
    return base;
  }

  function resolveWorkspaceDir(sessionId: SessionId, summary: SummaryState): { cwd: string; sokamiDataRoot: string } {
    const dataRoot = options.dataDir?.() ?? "";
    if (summary.worktree !== null && summary.worktree.path !== "") {
      return { cwd: summary.worktree.path, sokamiDataRoot: dataRoot };
    }
    const proj = options.project(summary);
    if (proj !== null) {
      return { cwd: proj.path, sokamiDataRoot: dataRoot };
    }
    if (dataRoot !== "") {
      const scratch = join(dataRoot, "workspaces", sessionId);
      mkdirSync(scratch, { recursive: true });
      return { cwd: scratch, sokamiDataRoot: dataRoot };
    }
    return { cwd: process.cwd(), sokamiDataRoot: "" };
  }

  function buildToolScope(sessionId: SessionId, summary: SummaryState, cwd: string): ToolScopeContext {
    return {
      sessionId,
      projectId: summary.projectId,
      cwd,
      delegationDepth: summary.delegationDepth,
    };
  }

  function resolveSessionTools(
    sessionId: SessionId,
    summary: SummaryState,
    cwd: string,
    overrides?: ReadonlyMap<string, string>,
    prevDeclared?: readonly ModelToolDefinition[],
  ): ModelToolDefinition[] {
    const toolService = options.getTools?.();
    if (toolService === undefined) return [];
    const effectiveOverrides = lockToolDescriptionOverrides(prevDeclared, overrides);
    const baselineOrder = prevDeclared?.map((tool) => tool.name);
    if (toolService.resolveModelDefinitions !== undefined) {
      return toolService.resolveModelDefinitions(
        buildToolScope(sessionId, summary, cwd),
        effectiveOverrides,
        baselineOrder,
      );
    }
    return toolService.listModelDefinitions(effectiveOverrides);
  }

  /** Optional discovery hints never evict an instruction, explicit reference or a tool/result pair.
   * Make this decision before the start transaction so replay and inspection see exactly what was sent. */
  function fitBootstrap(
    entries: BootstrapEntry[],
    events: readonly SessionEvent[],
    step: StepSnapshot,
    turnId: TurnId,
    declaredTools: ModelToolDefinition[],
    needDeclare: boolean,
    contextWindow: number,
    lockedPrompt: string | undefined,
    incoming?: {
      text: string | undefined;
      attachments: readonly UserAttachment[] | undefined;
      snapshots: readonly string[];
      extra: readonly PendingContext[];
    },
  ): BootstrapEntry[] {
    if (!entries.some((entry) => entry.auxiliary)) return entries;
    const resources = options.getResources?.();
    const resolveBlobPath = resources ? (id: ResourceId) => resources.getBlobPath(id) : undefined;
    const system = stepRequest(step, [], declaredTools, lockedPrompt).system;
    // A change of declarations invalidates a previous usage anchor. Include the exact pending
    // declarations in this read-only estimate without mutating the persisted event sequence.
    const baseline: readonly SessionEvent[] = needDeclare
      ? [
          ...events,
          {
            seq: (events.at(-1)?.seq ?? 0) + 1,
            turnId,
            createdAt: events.at(-1)?.createdAt ?? 0,
            type: "tools.declared",
            body: { tools: declaredTools },
          },
        ]
      : events;
    const { usage } = inspectSessionContext({
      events: baseline,
      contextWindow,
      currentSystemPrompt: system,
      currentSystemRevision: null,
      currentTools: declaredTools,
      nativeTimeline: nativeToolTimeline(models, step.model.id, step.provider.protocol),
      ...(resolveBlobPath ? { resolveBlobPath } : {}),
    });
    const config = options.getCompactionConfig?.() ?? { enabled: true, threshold: 0.8 };
    let free = Math.ceil(contextWindow * (config.enabled ? config.threshold : 1)) - 1 - usage.totalTokens;
    const cost = (source: string, text: string) =>
      estimateMessageTokens({ role: "user", text: formatSystemReminder(source, text) });
    if (incoming) {
      if (incoming.text !== undefined)
        free -= estimateMessageTokens({
          role: "user",
          text: formatUserTextWithAttachments(incoming.text, incoming.attachments, resolveBlobPath),
        });
      for (const attachment of incoming.attachments ?? [])
        if (attachment.kind === "image") free -= estimateImageTokens(attachment.width, attachment.height);
      for (const text of incoming.snapshots) free -= cost("session-reference", text);
      for (const extra of incoming.extra) free -= cost(extra.source, extra.text);
    }
    for (const entry of entries) if (!entry.auxiliary) free -= cost(entry.source, entry.text);
    return entries.filter((entry) => {
      if (!entry.auxiliary) return true;
      const tokens = cost(entry.source, entry.text);
      if (tokens > free) return false;
      free -= tokens;
      return true;
    });
  }

  function collectInitialContextSources(
    sessionId: SessionId,
    summary: SummaryState,
    cwd: string,
    events: readonly SessionEvent[],
    incomingUser?: IncomingUser,
  ): BootstrapEntry[] {
    const sources = options.getContextSources?.();
    if (sources === undefined || sources.length === 0) return [];
    const liveEvents = activeNonSupersededEvents(events);
    const boundarySeq = activeWindowBoundarySeq(liveEvents);
    const latestBySource = new Map<string, string>();
    for (const evt of liveEvents) {
      if (evt.seq > boundarySeq && evt.type === "context.message") {
        latestBySource.set(evt.body.source, evt.body.text.trim());
      }
    }
    const ordered = [...sources].sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id));
    const collected: BootstrapEntry[] = [];
    for (const src of ordered) {
      const previous = latestBySource.get(src.id);
      if (previous !== undefined && src.refreshWhenChanged !== true) continue;
      try {
        const text = src.collect({
          sessionId,
          projectId: summary.projectId,
          cwd,
          events: liveEvents,
          ...(incomingUser ? { incomingUser } : {}),
        });
        if (text !== null && text.trim() !== "") {
          if (src.refreshWhenChanged === true && previous === text.trim()) continue;
          collected.push({ source: src.id, text, ...(src.auxiliary ? { auxiliary: true } : {}) });
        }
      } catch (error) {
        options.error("session context source failed", { sessionId, source: src.id, error });
      }
    }
    return collected;
  }

  /**
   * Builds a frozen, compact digest of a referenced session:
   * - Skips injected `context.message` / `AGENTS.md` boilerplate so budget isn't wasted.
   * - Includes the latest completed compaction summary (when present) plus the NEWEST user/assistant exchanges
   *   within `SESSION_SNAPSHOT_BUDGET` characters so recent conclusions are never truncated away!
   */
  function buildFrozenSessionSnapshot(targetSessionId: SessionId): string | null {
    const targetSummary = store.summary(targetSessionId);
    // Reject missing, archived, or delegated subagent sessions from `@session` expansion.
    if (
      targetSummary === undefined ||
      targetSummary.archivedAt != null ||
      targetSummary.kind === "subagent" ||
      targetSummary.parentSessionId != null
    ) {
      return null;
    }
    const targetEvents = projectActiveEvents(store.events(targetSessionId));
    const boundarySeq = activeWindowBoundarySeq(targetEvents);
    const superseded = new Set<string>();
    let latestCompactionSummary = "";
    for (const evt of targetEvents) {
      if (evt.type === "turn.started" && evt.body.retryOf !== undefined) {
        superseded.add(evt.body.retryOf);
      } else if (evt.type === "compaction.completed" && evt.body.status === "completed") {
        latestCompactionSummary = evt.body.summary.trim();
      }
    }

    const title = targetSummary.title || targetSessionId;
    const header = `Referenced session "${title}" (${targetSessionId}) — frozen snapshot:`;
    const prefixChunks: string[] = [header];
    if (latestCompactionSummary !== "") {
      prefixChunks.push(`Compacted summary:\n${latestCompactionSummary.slice(0, 2500)}`);
    }

    const turnChunks: string[] = [];
    for (const evt of targetEvents) {
      if (evt.seq <= boundarySeq) continue;
      if (evt.turnId !== null && superseded.has(evt.turnId)) continue;
      if (evt.type === "user.message") {
        const text = evt.body.text.trim();
        if (text !== "") turnChunks.push(`User: ${text.slice(0, 1200)}`);
      } else if (evt.type === "assistant.message") {
        const text = evt.body.output.blocks
          .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        if (text !== "") turnChunks.push(`Assistant: ${text.slice(0, 1500)}`);
      }
    }

    // Fill from newest to oldest so the most recent findings and conclusions survive the budget!
    let remaining = SESSION_SNAPSHOT_BUDGET - prefixChunks.reduce((sum, s) => sum + s.length + 2, 0);
    const keptNewest: string[] = [];
    let omittedOlder = false;
    for (let i = turnChunks.length - 1; i >= 0; i--) {
      const piece = turnChunks[i];
      if (piece === undefined) continue;
      if (piece.length + 2 <= remaining) {
        keptNewest.push(piece);
        remaining -= piece.length + 2;
      } else {
        omittedOlder = true;
        break;
      }
    }
    keptNewest.reverse();

    const chunks = [...prefixChunks];
    if (omittedOlder) chunks.push("[... earlier turns omitted ...]");
    chunks.push(...keptNewest);
    return chunks.join("\n\n");
  }

  function extractSessionMentions(
    text: string,
    currentSessionId: SessionId,
    actor?: "human" | "subagent" | "schedule" | "channel" | "system",
  ): string[] {
    // Never expand `@session` mentions from untrusted IM channels, automated schedules, subagent delegations, or system messages.
    if (actor === "channel" || actor === "schedule" || actor === "subagent" || actor === "system") {
      return [];
    }
    const currentSummary = store.summary(currentSessionId);
    if (currentSummary?.kind === "subagent") {
      return [];
    }
    const refIds = extractValidSessionMentionIds(text, currentSessionId);
    const snapshots: string[] = [];
    for (const refId of refIds) {
      const snap = buildFrozenSessionSnapshot(refId);
      if (snap !== null) snapshots.push(snap);
    }
    return snapshots;
  }

  /** Collects image resource IDs strictly within the current active context window (skipping superseded turns). */
  function collectImageResourceIds(
    events: readonly SessionEvent[],
    extraAttachments?: readonly UserAttachment[],
  ): ResourceId[] {
    const activeEvents = projectActiveEvents(events);
    const boundarySeq = activeWindowBoundarySeq(activeEvents);
    const superseded = new Set<string>();
    for (const evt of activeEvents) {
      if (evt.type === "turn.started" && evt.body.retryOf !== undefined) {
        superseded.add(evt.body.retryOf);
      }
    }
    const ids: ResourceId[] = [];
    for (const evt of activeEvents) {
      if (evt.seq <= boundarySeq) continue;
      if (evt.turnId !== null && superseded.has(evt.turnId)) continue;
      if (evt.type === "user.message" && evt.body.attachments !== undefined) {
        for (const att of evt.body.attachments) {
          if (att.kind === "image" && !evt.body.missingResourceIds?.includes(att.resourceId)) ids.push(att.resourceId);
        }
      }
    }
    if (extraAttachments !== undefined) {
      for (const att of extraAttachments) {
        if (att.kind === "image") ids.push(att.resourceId);
      }
    }
    return ids;
  }

  function hydrateImageMap(
    imageIds: readonly ResourceId[],
    signal?: AbortSignal,
    required?: ReadonlySet<ResourceId>,
  ): Promise<Map<ResourceId, ModelImagePart>> {
    return hydrateResourceImages(
      options.getResources?.(),
      imageIds,
      signal,
      (resourceId, error) => {
        options.error("failed to hydrate image attachment", { resourceId, error });
        if (!required) throw error;
      },
      required,
    );
  }

  async function buildHydration(
    imageIds: readonly ResourceId[],
    signal: AbortSignal,
    required: ReadonlySet<ResourceId>,
  ): Promise<HistoryHydration> {
    const resources = options.getResources?.();
    const imageParts = await hydrateImageMap(imageIds, signal, required);
    return {
      imageParts,
      ...(resources !== undefined ? { resolveBlobPath: (id) => resources.getBlobPath(id) } : {}),
    };
  }

  function start(sessionId: SessionId, input: Parameters<typeof startTurn>[1]): TurnId {
    if (turns.has(sessionId)) return startTurn(sessionId, input);
    const release = store.retainTurnEvents(sessionId);
    try {
      return startTurn(sessionId, input);
    } finally {
      const current = turns.get(sessionId);
      if (current) void current.ended.then(release, release);
      else release();
    }
  }

  function startTurn(
    sessionId: SessionId,
    input:
      | {
          acceptedAt?: number;
          text: string;
          attachments?: UserAttachment[];
          delivery?: UserMessageDelivery;
          actor?: UserMessageActor;
          extraContexts?: ReadonlyArray<{ source: string; text: string }>;
          onTurnPersist?: (id: TurnId) => void;
          consumeQueued?: QueuedMessage;
        }
      | { systemContexts: readonly PendingContext[] }
      | { retryOf: TurnId; extraContexts?: ReadonlyArray<{ source: string; text: string }> },
  ): TurnId {
    const acceptedAt = ("acceptedAt" in input ? input.acceptedAt : undefined) ?? performance.now();
    const summary = store.requireSummary(sessionId);
    const retryOf = "retryOf" in input ? input.retryOf : undefined;
    const consumeQueued = "consumeQueued" in input ? input.consumeQueued : undefined;
    if (retryOf !== undefined && !store.hasTurn(sessionId, retryOf)) {
      throw turnError(TurnErrorCode.notFound, "the session has no such turn", { sessionId, turnId: retryOf });
    }
    const current = turns.get(sessionId);
    if (current !== undefined) {
      throw turnError(TurnErrorCode.alreadyRunning, "the session has a running turn", {
        sessionId,
        turnId: current.turn.id,
      });
    }
    if (options.isCompacting?.(sessionId)) {
      throw new SokamiError(SessionErrorCode.compactionRunning, "a compaction is already running for this session", {
        details: { sessionId },
      });
    }
    const lastTurnId = summary.lastTurn?.id ?? null;
    if (retryOf !== undefined && retryOf !== lastTurnId) {
      throw turnError(TurnErrorCode.notLast, "only the last turn can be retried", {
        sessionId,
        turnId: retryOf,
        lastTurnId,
      });
    }

    const { model, provider, effective, reasoning } = resolveStepConfig(sessionId, summary);
    const time = now();
    const rawEvents = store.events(sessionId);
    const activeEvents = projectActiveEvents(rawEvents);

    // Guard `retryOf`: reject turns that executed tools (irreversible side effects), sit behind a compaction/clear
    // boundary, or are system-initiated turns without a `user.message`.
    if (retryOf !== undefined) {
      const boundarySeq = activeWindowBoundarySeq(activeEvents);
      let firstSeqOfTurn = Number.POSITIVE_INFINITY;
      let hasUserMsg = false;
      for (const evt of activeEvents) {
        if (evt.turnId !== retryOf) continue;
        if (evt.seq < firstSeqOfTurn) firstSeqOfTurn = evt.seq;
        if (evt.type === "user.message") hasUserMsg = true;
        if (evt.type === "tool.call" || evt.type === "tool.result") {
          throw turnError(TurnErrorCode.notRetryable, "cannot retry a turn that executed tool calls", {
            sessionId,
            turnId: retryOf,
          });
        }
      }
      if (!hasUserMsg) {
        throw turnError(TurnErrorCode.notRetryable, "cannot retry a system-initiated turn", {
          sessionId,
          turnId: retryOf,
        });
      }
      if (firstSeqOfTurn <= boundarySeq) {
        throw turnError(TurnErrorCode.notRetryable, "cannot retry a turn before a compaction or plan reset boundary", {
          sessionId,
          turnId: retryOf,
        });
      }
    }

    const isSystemTurn = "systemContexts" in input;
    const text = isSystemTurn
      ? undefined
      : "text" in input
        ? input.text
        : retriedText(sessionId, activeEvents, input.retryOf);
    const attachments = isSystemTurn
      ? undefined
      : "text" in input
        ? input.attachments
        : retriedAttachments(sessionId, activeEvents, input.retryOf);
    const delivery = "text" in input ? input.delivery : undefined;
    const actor = isSystemTurn ? undefined : "text" in input ? input.actor : retriedActor(activeEvents, input.retryOf);
    const extraContexts: readonly PendingContext[] = isSystemTurn
      ? input.systemContexts
      : "text" in input
        ? (input.extraContexts ?? [])
        : (input.extraContexts ?? retriedExtraContexts(activeEvents, input.retryOf));

    // Non-vision guard: reject image attachments before writing any turn events if the model lacks image input!
    const hasInputImages = attachments?.some((a) => a.kind === "image") ?? false;
    if (hasInputImages && !model.input.includes("image")) {
      throw turnError(TurnErrorCode.imagesUnsupported, "the selected model does not support image inputs", {
        sessionId,
        modelId: model.id,
      });
    }

    const events = activeEvents;
    const prompts = options.getPrompts?.();
    const resources = options.getResources?.();

    const { cwd } = resolveWorkspaceDir(sessionId, summary);
    const turnId = newId("trn", time);
    const userItemId = newId("itm", time);
    const permissionMode = options.getPermissionMode?.(sessionId);
    const stepProject = effectiveProject(summary);
    const step: StepSnapshot = {
      stepId: newId("stp", time),
      itemId: newId("itm", time),
      promptVersion: SYSTEM_PROMPT_VERSION,
      date: localDate(time),
      os: options.os(),
      project: stepProject,
      provider: { id: provider.id, name: provider.name, protocol: effective.protocol, baseUrl: effective.baseUrl },
      model: { id: model.id, modelId: model.modelId, name: model.name },
      reasoning,
      maxOutputTokens: model.maxOutputTokens,
      ...(permissionMode === undefined ? {} : { permissionMode }),
    };

    const prevDeclared = lastDeclaredTools(events);
    const boundarySeqForTools = activeWindowBoundarySeq(events);
    const prevDeclaredInWindow =
      prevDeclared !== undefined && events.some((evt) => evt.seq > boundarySeqForTools && evt.type === "tools.declared")
        ? prevDeclared
        : undefined;
    const toolOverrides = prompts?.resolveToolDescriptionOverrides(summary.projectId);
    const declaredTools = resolveSessionTools(sessionId, summary, cwd, toolOverrides, prevDeclaredInWindow);
    const needDeclare =
      prevDeclared === undefined ? declaredTools.length > 0 : !toolsEqual(prevDeclared, declaredTools);

    // Lock the static system prompt on first step when `@sokami/host-prompts` is active so Prompt Cache stays stable.
    const existingSnapshot = latestSystemSnapshot(events);
    let lockedPrompt = existingSnapshot?.content;
    let lockedSystemParts = existingSnapshot?.parts;
    let initialSnapshot: { content: string; parts?: string[]; revision: string; source: "initial" } | undefined;
    const envInput = {
      date: step.date,
      os: step.os,
      project: step.project,
      hasTools: declaredTools.length > 0,
      cwd,
    };
    if (lockedPrompt === undefined && prompts !== undefined) {
      const rendered = prompts.renderSystem(summary.projectId);
      lockedPrompt = rendered.content;
      lockedSystemParts = rendered.parts !== undefined && rendered.parts.length >= 2 ? [...rendered.parts] : undefined;
      initialSnapshot = {
        content: rendered.content,
        ...(lockedSystemParts === undefined ? {} : { parts: lockedSystemParts }),
        revision: rendered.revision,
        source: "initial",
      };
    }

    const initialCandidates = collectWindowBootstrapEntries(
      sessionId,
      summary,
      cwd,
      events,
      step.project,
      envInput,
      text === undefined ? undefined : { itemId: userItemId, text },
    );

    // Freeze any `@session` mentions into immutable `context.message(source: "session-reference")` events.
    const sessionSnapshots = text === undefined ? [] : extractSessionMentions(text, sessionId, actor);

    const initialContextEntries = fitBootstrap(
      initialCandidates,
      events,
      step,
      turnId,
      declaredTools,
      needDeclare,
      model.contextWindow,
      lockedPrompt,
      { text, attachments, snapshots: sessionSnapshots, extra: extraContexts },
    );
    const cacheKey = resolveSessionCacheKey(sessionId, store);
    const previousEnd =
      retryOf === undefined ? activeEvents.findLast((event) => event.type === "turn.completed") : undefined;
    const preflightFirstKeptSeq =
      previousEnd !== undefined && previousEnd.seq > boundarySeqForTools ? previousEnd.seq + 1 : undefined;
    const preflightCfg = options.getCompactionConfig?.() ?? { enabled: true, threshold: 0.8 };
    const resolveBlobPathSync = resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;

    // F-P1-10: Detect first-step preflight compaction BEFORE committing `step.started` so `compaction.completed`
    // is ALWAYS persisted at `seq < step.started.seq`, keeping exact `seq < s` request replay invariant intact!
    let deferFirstStepForPreflight = false;
    if (preflightFirstKeptSeq !== undefined && preflightCfg.enabled && model.contextWindow !== undefined) {
      let synthSeq = (events.at(-1)?.seq ?? 0) + 1;
      const synthEvents: SessionEvent[] = [...events];
      if (initialSnapshot !== undefined) {
        synthEvents.push({
          seq: synthSeq++,
          type: "system.snapshot",
          turnId: null,
          createdAt: time,
          body: initialSnapshot,
        });
      }
      for (const ctxEntry of initialContextEntries) {
        synthEvents.push({
          seq: synthSeq++,
          type: "context.message",
          turnId: null,
          createdAt: time,
          body: { itemId: newId("itm", time), source: ctxEntry.source, text: ctxEntry.text },
        });
      }
      synthEvents.push({
        seq: synthSeq++,
        type: "turn.started",
        turnId,
        createdAt: time,
        body: retryOf === undefined ? {} : { retryOf },
      });
      for (const snap of sessionSnapshots) {
        synthEvents.push({
          seq: synthSeq++,
          type: "context.message",
          turnId,
          createdAt: time,
          body: { itemId: newId("itm", time), source: "session-reference", text: snap },
        });
      }
      for (const extra of extraContexts) {
        synthEvents.push({
          seq: synthSeq++,
          type: "context.message",
          turnId,
          createdAt: time,
          body: { itemId: newId("itm", time), source: extra.source, text: extra.text },
        });
      }
      if (text !== undefined) {
        synthEvents.push({
          seq: synthSeq++,
          type: "user.message",
          turnId,
          createdAt: time,
          body: {
            itemId: userItemId,
            text,
            ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
            ...(delivery === undefined ? {} : { delivery }),
            ...(actor === undefined ? {} : { actor }),
          },
        });
      }
      if (needDeclare) {
        synthEvents.push({
          seq: synthSeq++,
          type: "tools.declared",
          turnId,
          createdAt: time,
          body: { tools: declaredTools },
        });
      }
      const hydrationSync = resolveBlobPathSync === undefined ? undefined : { resolveBlobPath: resolveBlobPathSync };
      const projected = historyProjection(synthEvents, retryOf, hydrationSync);
      const req = stepRequest(
        step,
        projected.messages,
        declaredTools.length > 0 ? declaredTools : undefined,
        lockedPrompt,
        cacheKey,
        lockedSystemParts,
        projected.toolTimeline,
      );
      const nativeTimeline = nativeToolTimeline(models, req.modelId, req.protocol);
      let estimate = estimateProjectedInput(req, nativeTimeline);
      const anchored = estimateAnchoredInput(synthEvents, resolveBlobPathSync);
      if (anchored !== undefined) estimate = anchored;
      else if (estimate >= model.contextWindow) {
        const { usage } = inspectSessionContext({
          nativeTimeline,
          events: synthEvents,
          contextWindow: model.contextWindow,
          currentSystemPrompt: req.system,
          currentSystemRevision: null,
          currentTools: req.tools ?? [],
          ...(resolveBlobPathSync ? { resolveBlobPath: resolveBlobPathSync } : {}),
        });
        if (usage.anchored) estimate = usage.totalTokens;
      }
      if (estimate >= model.contextWindow * preflightCfg.threshold) {
        deferFirstStepForPreflight = true;
      }
    }

    const hasPreTurnSteer = store
      .listQueue(sessionId, "steer", { excludePaused: true })
      .some((msg) => msg.id !== consumeQueued?.id);
    const deferFirstStep = deferFirstStepForPreflight || hasPreTurnSteer;

    const appendTurnStart = (
      append: Parameters<SessionStore["write"]>[2] extends (a: infer A) => unknown ? A : never,
    ) => {
      if (attachments?.length) resources?.attachToSession(attachments, sessionId);
      if (initialSnapshot !== undefined) {
        append({ type: "system.snapshot", turnId: null, body: initialSnapshot });
      }
      for (const ctxEntry of initialContextEntries) {
        append({
          type: "context.message",
          turnId: null,
          body: { itemId: newId("itm", time), source: ctxEntry.source, text: ctxEntry.text },
        });
      }
      const started = append({ type: "turn.started", turnId, body: retryOf === undefined ? {} : { retryOf } });
      for (const snap of sessionSnapshots) {
        append({
          type: "context.message",
          turnId,
          body: { itemId: newId("itm", time), source: "session-reference", text: snap },
        });
      }
      for (const extra of extraContexts) {
        append({
          type: "context.message",
          turnId,
          body: { itemId: newId("itm", time), source: extra.source, text: extra.text },
        });
        extra.onPersist?.();
      }
      const user =
        text === undefined
          ? undefined
          : append({
              type: "user.message",
              turnId,
              body: {
                itemId: userItemId,
                text,
                ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
                ...(delivery === undefined ? {} : { delivery }),
                ...(actor === undefined ? {} : { actor }),
              },
            });
      if (needDeclare) {
        append({ type: "tools.declared", turnId, body: { tools: declaredTools } });
      }
      const stepEvt = deferFirstStep ? undefined : append({ type: "step.started", turnId, body: step });
      if ("onTurnPersist" in input) input.onTurnPersist?.(turnId);
      return { started, user, step: stepEvt };
    };
    const written =
      consumeQueued === undefined
        ? store.write(sessionId, time, appendTurnStart)
        : store.writeAndConsumeQueued(sessionId, time, consumeQueued, appendTurnStart);
    if (written === undefined) {
      throw new SokamiError(QueueErrorCode.notFound, "queued message changed or was removed before start", {
        details: { sessionId, ...(consumeQueued === undefined ? {} : { messageId: consumeQueued.id }) },
      });
    }
    const saved = written.result;

    const turn = startedTurn(saved.started);
    const item = startedAssistantItem(
      saved.step ?? { seq: 0, type: "step.started", turnId, createdAt: time, body: step },
    );
    const controller = new AbortController();
    const stepController = new AbortController();
    const stepSignal = AbortSignal.any([controller.signal, stepController.signal]);
    const steerController = new AbortController();
    const { promise: ended, resolve, reject } = Promise.withResolvers<void>();
    ended.catch(() => {});
    const entry: RunningTurn = {
      acceptedAt,
      preparingAt: acceptedAt,
      firstText: false,
      sessionId,
      turn,
      step,
      item: { ...item, blocks: [] },
      runningTools: new Map(),
      inStreamingStep: !deferFirstStep,
      inToolBatch: false,
      finishing: false,
      postBatchQueue: [],
      pendingContinuationContexts: [],
      controller,
      stepController,
      steerPreempted: false,
      steerController,
      finishingRan: false,
      cwd,
      projectId: summary.projectId,
      ended,
      settle: { resolve, reject },
    };
    turns.set(sessionId, entry);
    cacheWarmer.cancel(sessionId);
    if (retryOf !== undefined) {
      cancelPrecompaction(sessionId);
      lastStepFingerprints.delete(sessionId);
    }
    options.onTurnStarted?.({ sessionId, turnId, cwd, projectId: summary.projectId });

    const topic = sessionTopic(sessionId);
    rpc.notifyTopic(topic, "turn/started", { sessionId, seq: saved.started.seq, turn });
    if (saved.user !== undefined) {
      const userItem = userMessageItem(saved.user);
      notifyHistoryItem(rpc, topic, "item/started", { sessionId, seq: saved.user.seq, turnId, item: userItem });
      notifyHistoryItem(rpc, topic, "item/completed", { sessionId, seq: saved.user.seq, turnId, item: userItem });
    }
    if (saved.step !== undefined) {
      notifyHistoryItem(rpc, topic, "item/started", { sessionId, seq: saved.step.seq, turnId, item });
    }
    rpc.notify("session/updated", { session: summaryOf(written.summary) });
    if (retryOf !== undefined) {
      emitSessionStats(sessionId);
    }

    const imageIds = model.input.includes("image") ? collectImageResourceIds(events, attachments) : [];
    if (deferFirstStep) {
      void runLoop(entry, undefined, {
        step,
        stepSignal,
        declaredTools,
        lockedPrompt,
        lockedParts: lockedSystemParts,
        cacheKey,
        imageIds,
        retryOf,
        needsPreflightCompaction: deferFirstStepForPreflight && preflightFirstKeptSeq !== undefined,
        hasPreTurnSteer,
        firstKeptSeq: preflightFirstKeptSeq ?? saved.started.seq,
      });
      return turnId;
    }

    const stepSeq = saved.step?.seq ?? saved.started.seq;
    const firstStream = dispatchStepStream({
      entry,
      step,
      stepSignal,
      declaredTools,
      lockedPrompt,
      lockedParts: lockedSystemParts,
      cacheKey,
      imageIds,
      retryOf,
      ...(preflightFirstKeptSeq !== undefined ? { firstKeptSeq: preflightFirstKeptSeq } : {}),
      getEvents: () => store.events(sessionId).filter((e) => e.seq <= stepSeq),
    });
    void runLoop(entry, firstStream);
    return turnId;
  }

  /** Consumes one step's model stream to its terminal AssistantOutput (never throws). */
  async function consumeOneStep(
    entry: RunningTurn,
    stream: AsyncIterable<ModelStreamEvent>,
  ): Promise<{ output: AssistantOutput; completionStatus: "completed" | "interrupted" | "failed" | "steered" }> {
    const { sessionId } = entry;
    const turnId = entry.turn.id;
    const topic = sessionTopic(sessionId);
    let output: AssistantOutput | undefined;
    let thrown: { error: unknown } | undefined;
    let retries = 0;
    let firstTextMs: number | undefined;
    try {
      for await (const event of stream) {
        if (event.type === "start") continue;
        if (event.type === "retrying") retries++;
        if (!entry.firstText && event.type === "text.delta" && event.text.length) {
          entry.firstText = true;
          firstTextMs = Math.round(performance.now() - entry.acceptedAt);
        }
        if (event.type === "end") {
          output = event.output;
          if (output.timing && entry.dispatchedAt !== undefined) {
            const endedAt = performance.now();
            if (!entry.firstText && output.blocks.some((b) => b.type === "text" && b.text.length)) {
              entry.firstText = true;
              firstTextMs = Math.round(endedAt - entry.acceptedAt);
            }
            output = {
              ...output,
              timing: {
                ...output.timing,
                host: {
                  preparationMs: Math.round(entry.dispatchedAt - entry.preparingAt),
                  requestMs: Math.round(endedAt - entry.dispatchedAt),
                  retries,
                  ...(firstTextMs === undefined ? {} : { firstTextMs }),
                },
              },
            };
          }
          break;
        }
        fold(entry.item, event);
        rpc.notifyTopic(topic, "item/delta", { sessionId, turnId, itemId: entry.item.id, delta: event });
      }
    } catch (error) {
      thrown = { error };
    }
    const reason = entry.interruptReason;
    if (reason === undefined && entry.steerPreempted) {
      return {
        output: output ?? { blocks: structuredClone(entry.item.blocks), outcome: "interrupted" },
        completionStatus: "steered",
      };
    }
    if (output === undefined) {
      options.error("model stream violated its contract", {
        sessionId,
        turnId,
        violation: thrown === undefined ? "no end event" : "threw",
        ...(thrown === undefined ? {} : { error: thrown.error }),
      });
      const broken = brokenEnd(entry);
      return { output: broken.output, completionStatus: broken.completion.status };
    }
    if (output.outcome === "interrupted") {
      if (reason === undefined) {
        options.error("model stream violated its contract", { sessionId, turnId, violation: "unrequested stop" });
        const broken = brokenEnd(entry);
        return { output: broken.output, completionStatus: broken.completion.status };
      }
      return { output, completionStatus: "interrupted" };
    }
    if (output.outcome !== "failed") {
      evaluateStepCacheBreak(entry, output);
    } else {
      entry.pendingFingerprint = undefined;
    }
    return { output, completionStatus: output.outcome === "failed" ? "failed" : "completed" };
  }

  /** Executes a batch of tool calls from one assistant step with shared-parallel / exclusive-barrier scheduling. */
  async function executeToolBatch(
    entry: RunningTurn,
    toolCalls: readonly ToolCallBlock[],
    repeatTracker: RepeatToolTracker,
  ): Promise<void> {
    const toolService = options.getTools?.();
    const { sessionId, step } = entry;
    const turnId = entry.turn.id;
    const topic = sessionTopic(sessionId);
    const summary = store.requireSummary(sessionId);
    const model = models.getModel(summary.modelId);
    const modelSupportsImages = model?.input.includes("image") ?? false;
    const { cwd, sokamiDataRoot } = resolveWorkspaceDir(sessionId, summary);
    const toolScope = buildToolScope(sessionId, summary, cwd);

    // Partition into ordered execution groups: consecutive `shared` calls run concurrently (bounded pool),
    // while `exclusive` (or unknown/malformed) calls run alone as full barriers.
    const groups: { parallel: boolean; calls: ToolCallBlock[] }[] = [];
    const resolvedToolCache = new Map<string, ReturnType<NonNullable<typeof toolService>["get"]>>();
    for (const call of toolCalls) {
      let def = resolvedToolCache.get(call.name);
      if (def === undefined && !resolvedToolCache.has(call.name)) {
        def = toolService?.getForSession?.(call.name, toolScope) ?? toolService?.get(call.name);
        resolvedToolCache.set(call.name, def);
      }
      const isShared = call.argumentsError === undefined && def?.concurrency === "shared";
      const prev = groups.at(-1);
      if (isShared && prev?.parallel) {
        prev.calls.push(call);
      } else {
        groups.push({ parallel: isShared, calls: [call] });
      }
    }

    // Buffer all post-batch notices (nested AGENTS.md, repeat-tool reminders, hook contexts, mode changes, plan adoptions)
    // so NOTHING ever interleaves between `assistant(toolCall)` and all its `tool.result`s!
    const batchStartSeq = store.lastSeq(sessionId);
    const pendingNestedRulePaths: string[] = [];
    const pendingRepeatReminders: string[] = [];
    const pendingHookContexts: Array<{ source: string; text: string }> = [];
    let workspaceMutated = false;

    const runSingleCall = async (
      call: ToolCallBlock,
    ): Promise<{
      callItem: ToolCallItem;
      result: ToolResult;
      durationMs: number;
    }> => {
      const callTime = now();
      const callItemId = newId("itm", callTime);
      const writtenCall = store.write(sessionId, callTime, (append) =>
        append({
          type: "tool.call",
          turnId,
          body: {
            itemId: callItemId,
            stepId: step.stepId,
            callId: call.id,
            toolName: call.name,
            arguments: call.arguments,
            cwd,
          },
        }),
      );
      const callItem = startedToolCallItem(writtenCall.result);
      entry.runningTools.set(callItem.id, callItem);
      notifyHistoryItem(rpc, topic, "item/started", { sessionId, seq: writtenCall.result.seq, turnId, item: callItem });

      if (call.argumentsError !== undefined) {
        return {
          callItem,
          result: {
            content: [
              {
                type: "text",
                text: `Invalid JSON arguments for tool "${call.name}": ${call.argumentsError}. Please retry with valid JSON.`,
              },
            ],
            isError: true,
            outcome: "error",
          },
          durationMs: 0,
        };
      }

      if (toolService === undefined) {
        return {
          callItem,
          result: {
            content: [{ type: "text", text: `Tool "${call.name}" is unavailable: no tool service active.` }],
            isError: true,
            outcome: "error",
          },
          durationMs: 0,
        };
      }

      const startedPerf = performance.now();
      let pendingPreview = "";
      let pendingStream: "stdout" | "stderr" | "info" | undefined;
      let throttleTimer: NodeJS.Timeout | undefined;
      const flushDelta = (): void => {
        if (pendingPreview === "") return;
        const chunk = pendingPreview;
        const stream = pendingStream;
        pendingPreview = "";
        pendingStream = undefined;
        const nextPreview = `${callItem.outputPreview ?? ""}${chunk}`;
        callItem.outputPreview =
          nextPreview.length > MAX_TOOL_PREVIEW_CHARS
            ? nextPreview.slice(nextPreview.length - MAX_TOOL_PREVIEW_CHARS)
            : nextPreview;
        rpc.notifyTopic(topic, "item/delta", {
          sessionId,
          turnId,
          itemId: callItem.id,
          delta: { type: "tool.delta", ...(stream === undefined ? {} : { stream }), text: chunk },
        });
      };

      if (
        store.listQueue(sessionId, "steer", { excludePaused: true }).length > 0 &&
        !entry.steerController.signal.aborted
      ) {
        entry.steerController.abort();
      }

      const execCtx: ToolExecutionContext = {
        sessionId,
        turnId,
        stepId: step.stepId,
        callId: call.id,
        projectId: summary.projectId,
        cwd,
        workspaceRoot: cwd,
        sokamiDataRoot,
        delegationDepth: summary.delegationDepth,
        modelSupportsImages,
        signal: entry.controller.signal,
        steerSignal: entry.steerController.signal,
        onDelta(delta) {
          if (delta.text === "") return;
          if (pendingPreview !== "" && delta.stream !== pendingStream) {
            clearTimeout(throttleTimer);
            throttleTimer = undefined;
            flushDelta();
          }
          pendingPreview += delta.text;
          pendingStream = delta.stream;
          if (throttleTimer === undefined) {
            throttleTimer = setTimeout(() => {
              throttleTimer = undefined;
              flushDelta();
            }, TOOL_DELTA_THROTTLE_MS);
          }
        },
        onPhase(phase) {
          if (phase === null) {
            if (callItem.phase === undefined) return;
            delete callItem.phase;
          } else {
            if (callItem.phase === phase) return;
            callItem.phase = phase;
          }
          rpc.notifyTopic(topic, "item/delta", {
            sessionId,
            turnId,
            itemId: callItem.id,
            delta: { type: "tool.phase", phase },
          });
        },
      };

      const result = await toolService.execute(call.name, call.arguments, execCtx);
      clearTimeout(throttleTimer);
      flushDelta();
      delete callItem.phase;
      const durationMs = Math.max(0, Math.round(performance.now() - startedPerf));
      return { callItem, result, durationMs };
    };

    const commitCallResult = (item: ToolCallItem, result: ToolResult, durationMs: number): void => {
      const outcome = result.outcome ?? (result.isError ? "error" : "completed");
      const writtenResult = store.write(sessionId, now(), (append) => {
        const event = append({
          type: "tool.result",
          turnId,
          body: {
            itemId: item.id,
            stepId: item.stepId,
            callId: item.callId,
            toolName: item.toolName,
            content: result.content,
            isError: result.isError,
            ...(result.truncated === undefined ? {} : { truncated: result.truncated }),
            ...(result.resourceIds === undefined ? {} : { resourceIds: result.resourceIds }),
            ...(result.outputRef === undefined ? {} : { outputRef: result.outputRef }),
            ...(result.details === undefined ? {} : { details: result.details }),
            durationMs,
            outcome,
          },
        });
        if (outcome === "completed") result.onPersist?.();
        return event;
      });
      entry.runningTools.delete(item.id);
      const completed = completedToolCallItem(item, writtenResult.result);
      notifyHistoryItem(rpc, topic, "item/completed", {
        sessionId,
        seq: writtenResult.result.seq,
        turnId,
        item: completed,
      });
      emitSessionStats(sessionId);
    };

    // Context and repeat detection follow declaration order, regardless of wall-clock completion.
    const collectCallContext = (item: ToolCallItem, result: ToolResult) => {
      if (result.paths?.read !== undefined) pendingNestedRulePaths.push(...result.paths.read);
      if (result.paths?.modified !== undefined) {
        pendingNestedRulePaths.push(...result.paths.modified);
        if (result.paths.modified.length > 0) workspaceMutated = true;
      }
      // Also feed directory targets of `grep`, `list`, `glob`, and `shell` into nested `AGENTS.md` discovery (`S-11`).
      if (
        item.toolName === "grep" ||
        item.toolName === "list" ||
        item.toolName === "glob" ||
        item.toolName === "shell"
      ) {
        const argPath =
          typeof item.arguments.path === "string"
            ? item.arguments.path.trim()
            : typeof item.arguments.cwd === "string"
              ? item.arguments.cwd.trim()
              : "";
        if (argPath !== "") {
          pendingNestedRulePaths.push(resolve(entry.cwd, argPath));
        }
      }
      if (result.hookContext !== undefined && result.hookContext.length > 0) {
        pendingHookContexts.push(...result.hookContext);
      }
      if (!result.isError && (item.toolName === "shell" || item.toolName === "write" || item.toolName === "edit")) {
        workspaceMutated = true;
      }

      // Track consecutive identical and alternating 2-cycle calls to prevent silent infinite tool loops.
      // Passive waits that yielded early for a user steer and polling tools are exempt.
      if (result.details?.steered !== true) {
        const key = canonicalCallKey(item.toolName, item.arguments);
        const reminder = recordRepeatToolCall(repeatTracker, item.toolName, key);
        if (reminder !== null) {
          pendingRepeatReminders.push(reminder);
        }
      }
    };

    const recordSkippedCall = (call: ToolCallBlock, text: string): void => {
      const t = now();
      const callItemId = newId("itm", t);
      const written = store.write(sessionId, t, (append) => {
        const c = append({
          type: "tool.call",
          turnId,
          body: {
            itemId: callItemId,
            stepId: step.stepId,
            callId: call.id,
            toolName: call.name,
            arguments: call.arguments,
            cwd,
          },
        });
        const r = append({
          type: "tool.result",
          turnId,
          body: {
            itemId: callItemId,
            stepId: step.stepId,
            callId: call.id,
            toolName: call.name,
            content: [{ type: "text", text }],
            isError: true,
            durationMs: 0,
            outcome: "interrupted",
          },
        });
        return { c, r };
      });
      const item = startedToolCallItem(written.result.c);
      notifyHistoryItem(rpc, topic, "item/started", { sessionId, seq: written.result.c.seq, turnId, item });
      notifyHistoryItem(rpc, topic, "item/completed", {
        sessionId,
        seq: written.result.r.seq,
        turnId,
        item: completedToolCallItem(item, written.result.r),
      });
    };

    const skipReason = (): string | null => {
      if (entry.controller.signal.aborted) return "Skipped because the turn was stopped.";
      if (entry.steerController.signal.aborted) return "Skipped because the user sent a new message.";
      return null;
    };

    entry.inToolBatch = true;
    try {
      for (const group of groups) {
        const groupSkip = skipReason();
        if (groupSkip !== null) {
          // Record `interrupted` tool results for remaining unstarted calls so every toolCall has a matching toolResult.
          for (const call of group.calls) {
            recordSkippedCall(call, groupSkip);
          }
          continue;
        }

        if (!group.parallel || group.calls.length === 1) {
          for (const call of group.calls) {
            const callSkip = skipReason();
            if (callSkip !== null) {
              recordSkippedCall(call, callSkip);
              continue;
            }
            const outcome = await runSingleCall(call);
            commitCallResult(outcome.callItem, outcome.result, outcome.durationMs);
            collectCallContext(outcome.callItem, outcome.result);
          }
        } else {
          // Persist each outcome immediately; the group is still a barrier before any exclusive tool.
          const results: Array<{ callItem: ToolCallItem; result: ToolResult } | undefined> = [];
          let failed = false;
          let nextIdx = 0;
          const workers = Array.from(
            { length: Math.min(MAX_CONCURRENT_SHARED_TOOLS, group.calls.length) },
            async () => {
              while (true) {
                const idx = nextIdx;
                if (failed || idx >= group.calls.length) return;
                nextIdx += 1;
                const call = group.calls[idx];
                if (call !== undefined) {
                  const callSkip = skipReason();
                  if (callSkip !== null) {
                    recordSkippedCall(call, callSkip);
                  } else {
                    try {
                      const outcome = await runSingleCall(call);
                      commitCallResult(outcome.callItem, outcome.result, outcome.durationMs);
                      results[idx] = outcome;
                    } catch (error) {
                      failed = true;
                      throw error;
                    }
                  }
                }
              }
            },
          );
          const finished = await Promise.allSettled(workers);
          for (const worker of finished) if (worker.status === "rejected") throw worker.reason;
          for (const outcome of results) if (outcome) collectCallContext(outcome.callItem, outcome.result);
        }
      }
    } finally {
      entry.inToolBatch = false;
    }

    // Flush deferred external context/plan events (plan.adopted -> permission.mode_changed -> permission-mode)
    // strictly AFTER every `tool.result` of this batch is committed!
    const queuedPostBatch = entry.postBatchQueue.splice(0);
    for (const fn of queuedPostBatch) {
      fn();
    }

    // If a `plan.adopted(clearContext: true)` just reset the context window, re-inject root AGENTS.md right after!
    const prompts = options.getPrompts?.();
    const ruleRoot = entry.cwd !== "" ? entry.cwd : entry.step.project?.path;
    if (prompts !== undefined && ruleRoot !== undefined) {
      const postEvents = store.events(sessionId);
      const clearedInBatch = postEvents.some(
        (e) => e.seq > batchStartSeq && e.type === "plan.adopted" && e.body.clearContext,
      );
      if (clearedInBatch) {
        const loadedKeys = new Set(extractLoadedRulePaths(postEvents, ruleRoot).map(normalizeRulePathKey));
        const rootFiles = prompts
          .discoverRootRules(ruleRoot)
          .filter((f) => !loadedKeys.has(normalizeRulePathKey(f.path)));
        if (rootFiles.length > 0) {
          const t = now();
          store.write(sessionId, t, (append) =>
            append({
              type: "context.message",
              turnId: null,
              body: {
                itemId: newId("itm", t),
                source: "project-rules",
                text: prompts.formatRules(rootFiles, ruleRoot),
              },
            }),
          );
        }
      }

      if (entry.interruptReason === undefined && pendingNestedRulePaths.length > 0) {
        const loaded = new Set(extractLoadedRulePaths(store.events(sessionId), ruleRoot));
        const nested = prompts.discoverNestedRules(ruleRoot, pendingNestedRulePaths, loaded);
        if (nested.length > 0) {
          const t = now();
          store.write(sessionId, t, (append) =>
            append({
              type: "context.message",
              turnId,
              body: {
                itemId: newId("itm", t),
                source: "project-rules",
                text: prompts.formatRules(nested, ruleRoot),
              },
            }),
          );
        }
      }
    }

    if (entry.interruptReason === undefined && (pendingRepeatReminders.length > 0 || pendingHookContexts.length > 0)) {
      const t = now();
      store.write(sessionId, t, (append) => {
        for (const reminder of pendingRepeatReminders) {
          append({
            type: "context.message",
            turnId,
            body: { itemId: newId("itm", t), source: "repeat-tool-reminder", text: reminder },
          });
        }
        for (const hc of pendingHookContexts) {
          append({
            type: "context.message",
            turnId,
            body: { itemId: newId("itm", t), source: hc.source, text: hc.text },
          });
        }
      });
    }

    if (workspaceMutated) {
      options.onWorkspaceMutated?.(summary.projectId, sessionId);
    }
  }

  /** Resets the per-step steer yield signal and immediately re-arms it if another steer is already queued. */
  function resetSteerSignal(entry: RunningTurn): void {
    entry.steerController = new AbortController();
    if (store.listQueue(entry.sessionId, "steer", { excludePaused: true }).length > 0) {
      entry.steerController.abort();
    }
  }

  /**
   * Atomically drains pending mid-turn Steer messages (evaluating `UserPromptSubmit` hooks, attachments & `@session`
   * snapshots), binding each hook verdict strictly to the message ID and version that was checked so newly arrived,
   * edited, or deleted steer messages are never delivered unchecked or with stale verdicts.
   */
  async function drainSteerIntoTurn(entry: RunningTurn): Promise<boolean> {
    const MAX_STEER_DRAIN_PASSES = 16;
    const verdictCache = new Map<
      string,
      { blockReason?: string; extraContexts: Array<{ source: string; text: string }> }
    >();
    const topic = sessionTopic(entry.sessionId);
    const turnId = entry.turn.id;
    let anyDelivered = false;

    for (let pass = 0; pass < MAX_STEER_DRAIN_PASSES; pass++) {
      const peeked = store.listQueue(entry.sessionId, "steer", { excludePaused: true });
      if (peeked.length === 0) break;

      const checked: QueuedMessage[] = [];
      for (const msg of peeked) {
        if (entry.controller.signal.aborted || entry.interruptReason !== undefined) return false;
        const versionKey = queuedMessageVersionKey(msg);
        if (!verdictCache.has(versionKey)) {
          const current = store.getQueuedMessage(entry.sessionId, msg.id);
          if (current === undefined || !queuedMessageMatchesVersion(current, msg)) continue;
          if (options.evaluateBeforeUserMessage !== undefined) {
            try {
              const evaluated = await options.evaluateBeforeUserMessage({
                sessionId: entry.sessionId,
                text: msg.text,
                signal: entry.controller.signal,
              });
              verdictCache.set(versionKey, evaluated);
            } catch (error) {
              options.error("steer before-user-message hook failed", {
                sessionId: entry.sessionId,
                messageId: msg.id,
                error,
              });
              verdictCache.set(versionKey, {
                blockReason: "UserPromptSubmit hook failed",
                extraContexts: [],
              });
            }
          } else {
            verdictCache.set(versionKey, { extraContexts: [] });
          }
        }
        checked.push(msg);
      }
      if (entry.controller.signal.aborted || entry.interruptReason !== undefined) return false;
      if (checked.length === 0) continue;

      const time = now();
      const drained = store.writeAndDrainSteer(
        entry.sessionId,
        time,
        checked,
        (steers, append) => {
          const userEvents: EventOf<"user.message">[] = [];
          for (const msg of steers) {
            const verdict = verdictCache.get(queuedMessageVersionKey(msg));
            if (verdict === undefined || verdict.blockReason !== undefined) continue;
            if (msg.attachments?.length) {
              options.getResources?.()?.attachToSession(msg.attachments, entry.sessionId);
            }
            const snapshots = extractSessionMentions(msg.text, entry.sessionId, msg.actor);
            for (const snap of snapshots) {
              append({
                type: "context.message",
                turnId,
                body: { itemId: newId("itm", time), source: "session-reference", text: snap },
              });
            }
            for (const hc of verdict.extraContexts) {
              append({
                type: "context.message",
                turnId,
                body: { itemId: newId("itm", time), source: hc.source, text: hc.text },
              });
            }
            userEvents.push(
              append({
                type: "user.message",
                turnId,
                body: {
                  itemId: newId("itm", time),
                  text: msg.text,
                  ...(msg.attachments !== undefined && msg.attachments.length > 0
                    ? { attachments: msg.attachments }
                    : {}),
                  delivery: "steer",
                  ...(msg.actor === undefined ? {} : { actor: msg.actor }),
                },
              }),
            );
          }
          return userEvents;
        },
        (msg) => verdictCache.get(queuedMessageVersionKey(msg))?.blockReason,
      );
      if (drained === undefined) {
        if (store.listQueue(entry.sessionId, "steer", { excludePaused: true }).length === 0) break;
        continue;
      }

      for (const evt of drained.result) {
        const userItem = userMessageItem(evt);
        notifyHistoryItem(rpc, topic, "item/started", {
          sessionId: entry.sessionId,
          seq: evt.seq,
          turnId,
          item: userItem,
        });
        notifyHistoryItem(rpc, topic, "item/completed", {
          sessionId: entry.sessionId,
          seq: evt.seq,
          turnId,
          item: userItem,
        });
      }
      for (const msg of drained.steers) {
        const verdict = verdictCache.get(queuedMessageVersionKey(msg));
        if (verdict?.blockReason !== undefined) {
          rpc.notify("session/queueBlocked", {
            sessionId: entry.sessionId,
            messageId: msg.id,
            mode: msg.mode,
            text: msg.text,
            ...(msg.attachments !== undefined && msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
            reason: verdict.blockReason,
          });
        }
      }
      rpc.notify("session/queueUpdated", { sessionId: entry.sessionId, messages: store.listQueue(entry.sessionId) });
      if (drained.result.length > 0) anyDelivered = true;
    }

    resetSteerSignal(entry);
    return anyDelivered;
  }

  /** Broadcasts authoritative whole-log session telemetry after settled steps, tools, retries, or turn completion. */
  function emitSessionStats(sessionId: SessionId): void {
    const stats = store.history.stats(sessionId);
    if (hasSessionStatsActivity(stats)) {
      rpc.notifyTopic(sessionTopic(sessionId), "session/statsUpdated", { sessionId, stats });
    }
  }

  /** Broadcasts lightweight dual-metric context usage when prompts or tools are active. */
  function emitContextUsageIfActive(sessionId: SessionId, summary: SummaryState): void {
    const prompts = options.getPrompts?.();
    const tools = options.getTools?.();
    if (prompts === undefined && tools === undefined) return;
    const model = models.getModel(summary.modelId);
    const contextWindow = model?.contextWindow ?? 128_000;
    const proj = effectiveProject(summary);
    const { cwd } = resolveWorkspaceDir(sessionId, summary);
    const overrides = prompts?.resolveToolDescriptionOverrides(summary.projectId);
    const currentTools = resolveSessionTools(sessionId, summary, cwd, overrides);
    const resources = options.getResources?.();
    const resolveBlobPath = resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;
    const currentSystem =
      prompts !== undefined
        ? prompts.renderSystem(summary.projectId)
        : {
            content: renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
              date: localDate(now()),
              os: options.os(),
              project: proj,
            }),
            revision: null as string | null,
          };
    const inspection = inspectSessionContext({
      nativeTimeline: nativeToolTimeline(models, summary.modelId, summary.protocol),
      events: store.eventsFromActiveCheckpoint(sessionId),
      contextWindow,
      currentSystemPrompt: currentSystem.content,
      currentSystemRevision: currentSystem.revision,
      currentTools,
      ruleBaseRoot: cwd,
      ...(resolveBlobPath === undefined ? {} : { resolveBlobPath }),
    });
    rpc.notifyTopic(sessionTopic(sessionId), "session/contextUsage", { sessionId, usage: inspection.usage });
  }

  /** Runs auto-compaction (`threshold` or `overflow`) inside the active turn loop. */
  async function tryAutoCompact(
    entry: RunningTurn,
    trigger: "threshold" | "overflow",
    firstKeptSeq?: number,
  ): Promise<boolean> {
    const cfg = options.getCompactionConfig?.() ?? { enabled: true, threshold: 0.8, compactionModelId: null };
    if (!cfg.enabled) return false;
    const summary = store.requireSummary(entry.sessionId);
    const prompts = options.getPrompts?.();
    const resources = options.getResources?.();
    const resolveBlobPath = resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;
    const proj = effectiveProject(summary);
    const { cwd } = resolveWorkspaceDir(entry.sessionId, summary);

    // A first-step preflight already measured the frozen request, including the incoming user message.
    if (trigger === "threshold" && firstKeptSeq === undefined) {
      const model = models.getModel(summary.modelId);
      const contextWindow = model?.contextWindow ?? 128_000;
      const overrides = prompts?.resolveToolDescriptionOverrides(summary.projectId);
      const currentTools = resolveSessionTools(entry.sessionId, summary, cwd, overrides);
      const fallbackSys =
        prompts !== undefined
          ? prompts.renderSystem(summary.projectId).content
          : renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
              date: localDate(now()),
              os: options.os(),
              project: proj,
            });
      const inspection = inspectSessionContext({
        nativeTimeline: nativeToolTimeline(models, summary.modelId, summary.protocol),
        events: store.eventsFromActiveCheckpoint(entry.sessionId),
        contextWindow,
        currentSystemPrompt: fallbackSys,
        currentSystemRevision: null,
        currentTools,
        ...(resolveBlobPath === undefined ? {} : { resolveBlobPath }),
      });
      if (inspection.usage.ratio < cfg.threshold) return false;
    }

    if (options.onPreCompact !== undefined) {
      try {
        await options.onPreCompact({
          sessionId: entry.sessionId,
          cwd,
          projectId: summary.projectId,
          trigger,
          signal: entry.controller.signal,
        });
      } catch (error) {
        options.error("pre-compact hook failed", { sessionId: entry.sessionId, trigger, error });
      }
    }
    if (entry.controller.signal.aborted || entry.interruptReason !== undefined) {
      return false;
    }

    let precomputed: PrecomputedCompaction | undefined;
    if (trigger === "threshold" && cfg.compactionModelId === null) {
      const slot = precomputedCompactions.get(entry.sessionId);
      precomputedCompactions.delete(entry.sessionId);
      if (slot !== undefined) {
        if (slot.expiresAt > now()) {
          if (slot.result !== undefined) {
            if (slot.result !== null) precomputed = slot.result;
          } else {
            const onTurnAbort = (): void => {
              if (!slot.controller.signal.aborted) slot.controller.abort();
            };
            entry.controller.signal.addEventListener("abort", onTurnAbort, { once: true });
            try {
              if (entry.controller.signal.aborted) onTurnAbort();
              const resolved = await slot.promise.catch(() => null);
              if (resolved !== null && !entry.controller.signal.aborted) {
                precomputed = resolved;
              } else if (resolved !== null) {
                logDiscardedPrecompaction(entry.sessionId, slot, "turn_aborted");
              }
            } finally {
              entry.controller.signal.removeEventListener("abort", onTurnAbort);
            }
          }
        } else {
          if (!slot.controller.signal.aborted) slot.controller.abort();
          logDiscardedPrecompaction(entry.sessionId, slot, "expired");
        }
      }
    } else {
      cancelPrecompaction(entry.sessionId, "trigger_mismatch");
    }

    try {
      const resolvedTools = resolveSessionTools(
        entry.sessionId,
        summary,
        cwd,
        prompts?.resolveToolDescriptionOverrides(summary.projectId),
      );
      const result = await runSessionCompaction(
        {
          store,
          models,
          rpc,
          now,
          getCompactionPrompt: (pid) => prompts?.resolveSlot("compaction", pid).content ?? "",
          getFallbackSystemPrompt: (events) => {
            const locked = latestSystemSnapshot(events);
            if (locked !== undefined) return locked.content;
            if (prompts !== undefined) {
              return prompts.renderSystem(summary.projectId).content;
            }
            return renderSystemPrompt(SYSTEM_PROMPT_VERSION, {
              date: localDate(now()),
              os: options.os(),
              project: proj,
            });
          },
          getTools: () => resolvedTools,
          ...(resolveBlobPath === undefined ? {} : { resolveBlobPath }),
          hydrateImages: (imageIds, signal) => hydrateImageMap(imageIds, signal),
        },
        {
          sessionId: entry.sessionId,
          trigger,
          compactionModelId: cfg.compactionModelId,
          ...(cfg.compactionReasoning === undefined ? {} : { compactionReasoning: cfg.compactionReasoning }),
          cacheKey: resolveSessionCacheKey(entry.sessionId, store),
          signal: entry.controller.signal,
          activeTurnId: entry.turn.id,
          ...(firstKeptSeq === undefined ? {} : { firstKeptSeq }),
          ...(precomputed === undefined ? {} : { precomputed }),
        },
      );
      if (result.status === "completed") {
        // Intentional window reset: clear prior prefix fingerprint so post-compaction step isn't flagged as unexpected break.
        lastStepFingerprints.delete(entry.sessionId);
      }
      emitContextUsageIfActive(entry.sessionId, summary);
      return result.status === "completed";
    } catch (error) {
      options.error("auto-compaction failed", { sessionId: entry.sessionId, trigger, error });
      return false;
    }
  }

  function collectWindowBootstrapEntries(
    sessionId: SessionId,
    summary: SummaryState,
    cwd: string,
    events: readonly SessionEvent[],
    project: StepSnapshot["project"],
    envInput: { date: string; os: string; project: StepSnapshot["project"]; hasTools: boolean; cwd: string },
    incomingUser?: IncomingUser,
  ): BootstrapEntry[] {
    const prompts = options.getPrompts?.();
    const entries: BootstrapEntry[] = [];
    const ruleRoot = cwd !== "" ? cwd : project?.path;
    if (prompts !== undefined && ruleRoot !== undefined) {
      const loadedKeys = new Set(extractLoadedRulePaths(events, ruleRoot).map(normalizeRulePathKey));
      const rootFiles = prompts
        .discoverRootRules(ruleRoot)
        .filter((f) => !loadedKeys.has(normalizeRulePathKey(f.path)));
      if (rootFiles.length > 0)
        entries.push({ source: "project-rules", text: prompts.formatRules(rootFiles, ruleRoot) });
    }
    entries.push(...collectInitialContextSources(sessionId, summary, cwd, events, incomingUser));
    if (prompts?.renderEnvironment !== undefined) {
      const envUpdate = computeEnvironmentContextUpdate(events, prompts.renderEnvironment(envInput));
      if (envUpdate !== undefined) {
        // F-P1-86: Keep volatile `environment` AFTER static catalogs & `environment-shell` (only before `permission-mode`),
        // never splicing it ahead of `environment-shell` where it would break shared static KV cache prefixes.
        const permIdx = entries.findIndex((item) => item.source === "permission-mode");
        if (permIdx === -1) entries.push({ source: "environment", text: envUpdate });
        else entries.splice(permIdx, 0, { source: "environment", text: envUpdate });
      }
    }
    return entries;
  }

  /** Opens step N (N >= 2) inside an active turn and returns its model stream. */
  function beginNextStep(entry: RunningTurn): AsyncIterable<ModelStreamEvent> {
    entry.preparingAt = performance.now();
    entry.dispatchedAt = undefined;
    const { sessionId } = entry;
    const turnId = entry.turn.id;
    const summary = store.requireSummary(sessionId);
    const { model, provider, effective, reasoning } = resolveStepConfig(sessionId, summary);
    const time = now();
    const prompts = options.getPrompts?.();
    const stepProject = effectiveProject(summary);
    const preEvents = activeNonSupersededEvents(store.events(sessionId));

    const permissionMode = options.getPermissionMode?.(sessionId);
    const step: StepSnapshot = {
      stepId: newId("stp", time),
      itemId: newId("itm", time),
      promptVersion: SYSTEM_PROMPT_VERSION,
      date: localDate(time),
      os: options.os(),
      project: stepProject,
      provider: { id: provider.id, name: provider.name, protocol: effective.protocol, baseUrl: effective.baseUrl },
      model: { id: model.id, modelId: model.modelId, name: model.name },
      reasoning,
      maxOutputTokens: model.maxOutputTokens,
      ...(permissionMode === undefined ? {} : { permissionMode }),
    };
    const prevDeclared = lastDeclaredTools(preEvents);
    const nextBoundarySeq = activeWindowBoundarySeq(preEvents);
    const prevDeclaredInWindow =
      prevDeclared !== undefined && preEvents.some((evt) => evt.seq > nextBoundarySeq && evt.type === "tools.declared")
        ? prevDeclared
        : undefined;
    const declaredTools = resolveSessionTools(
      sessionId,
      summary,
      entry.cwd,
      prompts?.resolveToolDescriptionOverrides(summary.projectId),
      prevDeclaredInWindow,
    );
    const needDeclare =
      prevDeclared === undefined ? declaredTools.length > 0 : !toolsEqual(prevDeclared, declaredTools);

    const nextCandidates = collectWindowBootstrapEntries(sessionId, summary, entry.cwd, preEvents, stepProject, {
      date: step.date,
      os: step.os,
      project: stepProject,
      hasTools: declaredTools.length > 0,
      cwd: entry.cwd,
    });

    const missingContextSources = fitBootstrap(
      nextCandidates,
      preEvents,
      step,
      turnId,
      declaredTools,
      needDeclare,
      model.contextWindow,
      latestSystemSnapshot(preEvents)?.content,
    );
    const written = store.write(sessionId, time, (append) => {
      for (const ctxEntry of missingContextSources) {
        append({
          type: "context.message",
          turnId: null,
          body: { itemId: newId("itm", time), source: ctxEntry.source, text: ctxEntry.text },
        });
      }
      if (needDeclare) append({ type: "tools.declared", turnId, body: { tools: declaredTools } });
      return append({ type: "step.started", turnId, body: step });
    });
    const events = store.events(sessionId);
    const nextLockedSnapshot = latestSystemSnapshot(events);
    const lockedPrompt = nextLockedSnapshot?.content;
    const nextLockedParts = nextLockedSnapshot?.parts;
    const imageIds = model.input.includes("image") ? collectImageResourceIds(events) : [];

    const item = startedAssistantItem(written.result);
    entry.step = step;
    entry.item = { ...item, blocks: [] };
    entry.stepController = new AbortController();
    entry.steerPreempted = false;
    const stepSignal = AbortSignal.any([entry.controller.signal, entry.stepController.signal]);
    entry.inStreamingStep = true;
    notifyHistoryItem(rpc, sessionTopic(sessionId), "item/started", {
      sessionId,
      seq: written.result.seq,
      turnId,
      item,
    });

    return dispatchStepStream({
      entry,
      step,
      stepSignal,
      declaredTools,
      lockedPrompt,
      lockedParts: nextLockedParts,
      cacheKey: resolveSessionCacheKey(sessionId, store),
      imageIds,
      getEvents: () => events,
    });
  }

  function dispatchStepStream(params: {
    entry: RunningTurn;
    step: StepSnapshot;
    stepSignal: AbortSignal;
    declaredTools: ModelToolDefinition[];
    lockedPrompt: string | undefined;
    lockedParts: readonly string[] | undefined;
    cacheKey: string;
    imageIds: readonly ResourceId[];
    retryOf?: TurnId | undefined;
    firstKeptSeq?: number;
    getEvents: () => readonly SessionEvent[];
  }): AsyncIterable<ModelStreamEvent> {
    const resources = options.getResources?.();
    const resolveBlobPath = resources !== undefined ? (id: ResourceId) => resources.getBlobPath(id) : undefined;
    const initialEvents = params.getEvents();
    const required = new Set<ResourceId>();
    if (params.imageIds.length) {
      const floor = activeWindowBoundarySeq(initialEvents);
      for (const event of initialEvents) {
        if (event.seq <= floor || event.turnId !== params.entry.turn.id || event.type !== "user.message") continue;
        for (const a of event.body.attachments ?? []) if (a.kind === "image") required.add(a.resourceId);
      }
    }
    const build = (
      hydration: HistoryHydration | undefined,
      events = initialEvents,
    ): AsyncIterable<ModelStreamEvent> => {
      const projected = historyProjection(events, params.retryOf, hydration);
      if (required.size) {
        const sent = new Set(projected.messages.flatMap((m) => (m.role === "user" ? (m.images ?? []) : [])));
        const missing = [...required].filter((id) => {
          const part = hydration?.imageParts?.get(id);
          return !part || !sent.has(part);
        });
        if (missing.length) {
          const filenames = new Set<string>();
          for (const evt of events) {
            if (evt.type !== "user.message" || evt.turnId !== params.entry.turn.id) continue;
            for (const att of evt.body.attachments ?? [])
              if (missing.includes(att.resourceId)) filenames.add(att.filename ?? att.resourceId);
          }
          return (async function* (): AsyncIterable<ModelStreamEvent> {
            yield {
              type: "end",
              output: {
                outcome: "failed",
                blocks: [],
                error: {
                  code: "model.image_unavailable",
                  message:
                    "Request not sent. An image could not be read or exceeded the image budget. Check the attachments and retry.",
                  rawMessage: `Image input unavailable. Request not sent. Check or reduce attachments: ${[...filenames].join(", ")}`,
                },
              },
            };
          })();
        }
      }
      const request = stepRequest(
        params.step,
        projected.messages,
        params.declaredTools.length > 0 ? params.declaredTools : undefined,
        params.lockedPrompt,
        params.cacheKey,
        params.lockedParts,
        projected.toolTimeline,
      );
      const window = models.getModel(request.modelId)?.contextWindow;
      if (window !== undefined) {
        const nativeTimeline = nativeToolTimeline(models, request.modelId, request.protocol);
        let estimate = estimateProjectedInput(request, nativeTimeline);
        const config = options.getCompactionConfig?.() ?? { enabled: true, threshold: 0.8 };
        const firstKeptSeq = params.firstKeptSeq;
        const preflight =
          config.enabled && firstKeptSeq !== undefined && params.entry.preflightCompactionStep !== params.step.stepId;
        // A provider can measure a larger prefix than the local estimate. Only inspect the tail
        // after its most recent response on ordinary new turns. Resets invalidate that anchor.
        const anchored = firstKeptSeq !== undefined ? estimateAnchoredInput(events, resolveBlobPath) : undefined;
        if (anchored !== undefined) estimate = anchored;
        else if (estimate >= window) {
          const { usage } = inspectSessionContext({
            nativeTimeline,
            events,
            contextWindow: window,
            currentSystemPrompt: request.system,
            currentSystemRevision: null,
            currentTools: request.tools ?? [],
            ...(resolveBlobPath ? { resolveBlobPath } : {}),
          });
          if (usage.anchored) estimate = usage.totalTokens;
        }
        if (preflight && estimate >= window * config.threshold) {
          params.entry.preflightCompactionStep = params.step.stepId;
          return (async function* () {
            const compacted = await tryAutoCompact(params.entry, "threshold", firstKeptSeq);
            if (params.stepSignal.aborted) {
              yield { type: "end" as const, output: { blocks: [], outcome: "interrupted" as const } };
              return;
            }
            // Keep the step's input fence. Concurrent messages are for later model steps.
            const checkpoint = compacted
              ? store
                  .events(params.entry.sessionId)
                  .findLast((event) => event.type === "compaction.completed" && event.body.status === "completed")
              : undefined;
            yield* build(hydration, checkpoint ? [...events, checkpoint] : events);
          })();
        }
        if (estimate >= window) {
          // Reuse the single overflow recovery path. Never truncate the task, a tool/result pair or a signed block.
          return (async function* (): AsyncIterable<ModelStreamEvent> {
            yield {
              type: "end",
              output: {
                outcome: "failed",
                blocks: [],
                error: {
                  code: "model.context_overflow",
                  message: "Input exceeds the model context window",
                  rawMessage: `Projected input needs approximately ${estimate} tokens for a ${window}-token context. System prompt and tool definitions alone use about ${estimateProjectedInput({ system: request.system, messages: [], tools: request.tools ?? [] })} tokens. Request not sent.`,
                },
              },
            };
          })();
        }
        request.estimatedInputTokens = estimate;
      }
      recordDispatchedRequest(params.entry, request);
      params.entry.dispatchedAt = performance.now();
      return models.stream(request, params.stepSignal);
    };
    if (params.imageIds.length === 0) {
      return build(resolveBlobPath === undefined ? undefined : { resolveBlobPath });
    }
    return (async function* () {
      const hydration = await buildHydration(params.imageIds, params.stepSignal, required);
      if (params.stepSignal.aborted) {
        yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
        return;
      }
      yield* build(hydration);
    })();
  }

  async function safeFinishTurn(
    entry: RunningTurn,
    finalAssistant: AssistantOutput | undefined,
    completion: EventOf<"turn.completed">["body"],
  ): Promise<void> {
    try {
      await finishTurn(entry, finalAssistant, completion);
    } catch {
      // Recorded in finishTurn (sets pendingSave).
    }
  }

  function persistAssistantStep(
    entry: RunningTurn,
    output: AssistantOutput,
    opts: { flushPostBatch: boolean; includeCacheBreak: boolean },
  ) {
    const stepBreak = opts.includeCacheBreak ? consumeStepCacheBreak(entry) : undefined;
    const written = store.write(entry.sessionId, now(), (append) =>
      append({
        type: "assistant.message",
        turnId: entry.turn.id,
        body: {
          itemId: entry.step.itemId,
          stepId: entry.step.stepId,
          output,
          ...(stepBreak === undefined ? {} : { cacheBreak: stepBreak }),
        },
      }),
    );
    if (opts.flushPostBatch) flushPostBatchQueue(entry);
    notifyHistoryItem(rpc, sessionTopic(entry.sessionId), "item/completed", {
      sessionId: entry.sessionId,
      seq: written.result.seq,
      turnId: entry.turn.id,
      item: completedAssistantItem(entry.item, written.result),
    });
    emitSessionStats(entry.sessionId);
    return written;
  }

  function appendContextMessages(entry: RunningTurn, items: readonly PendingContext[]): void {
    if (items.length === 0) return;
    const t = now();
    store.write(entry.sessionId, t, (append) => {
      for (const ctxMsg of items) {
        append({
          type: "context.message",
          turnId: entry.turn.id,
          body: { itemId: newId("itm", t), source: ctxMsg.source, text: ctxMsg.text },
        });
        ctxMsg.onPersist?.();
      }
    });
  }

  async function tryBeginNextStep(
    entry: RunningTurn,
    errorMessage: string,
  ): Promise<AsyncIterable<ModelStreamEvent> | null> {
    try {
      return beginNextStep(entry);
    } catch (error) {
      options.error(errorMessage, { sessionId: entry.sessionId, turnId: entry.turn.id, error });
      await safeFinishTurn(entry, undefined, { status: "failed" });
      return null;
    }
  }

  /** Finalizes the turn atomically, awaiting `onTurnFinishing`, emitting notifications, and draining next `queue`. */
  async function finishTurn(
    entry: RunningTurn,
    finalAssistant: AssistantOutput | undefined,
    completion: EventOf<"turn.completed">["body"],
  ): Promise<void> {
    const { sessionId } = entry;
    const turnId = entry.turn.id;
    entry.finishing = true;
    entry.inStreamingStep = false;

    if (!entry.finishingRan && options.onTurnFinishing !== undefined) {
      entry.finishingRan = true;
      try {
        await options.onTurnFinishing({
          sessionId,
          turnId,
          cwd: entry.cwd,
          projectId: entry.projectId,
          status: completion.status,
        });
      } catch (error) {
        options.error("turn finishing hook failed", { sessionId, turnId, error });
      }
    }

    commitTurnEnd(entry, finalAssistant, completion);
  }

  function flushPostBatchQueue(entry: RunningTurn): void {
    const queuedPostBatch = entry.postBatchQueue.splice(0);
    for (const fn of queuedPostBatch) {
      try {
        fn();
      } catch (error) {
        options.error("post-batch callback failed", { sessionId: entry.sessionId, error });
      }
    }
  }

  function commitTurnEnd(
    entry: RunningTurn,
    finalAssistant: AssistantOutput | undefined,
    completion: EventOf<"turn.completed">["body"],
  ): void {
    const { sessionId, step } = entry;
    const turnId = entry.turn.id;
    const finalCacheBreak = finalAssistant === undefined ? undefined : consumeStepCacheBreak(entry);
    const save = () =>
      store.write(sessionId, now(), (append) => ({
        message:
          finalAssistant === undefined
            ? undefined
            : append({
                type: "assistant.message",
                turnId,
                body: {
                  itemId: step.itemId,
                  stepId: step.stepId,
                  output: finalAssistant,
                  ...(finalCacheBreak === undefined ? {} : { cacheBreak: finalCacheBreak }),
                },
              }),
        completed: append({ type: "turn.completed", turnId, body: completion }),
      }));

    let written: ReturnType<typeof save>;
    try {
      written = save();
    } catch (error) {
      options.error("turn end not saved", { sessionId, turnId, error });
      entry.pendingSave = () => commitTurnEnd(entry, finalAssistant, completion);
      entry.settle.reject(error);
      throw error;
    }

    entry.pendingSave = undefined;
    turns.delete(sessionId);
    // Flush any deferred callbacks (e.g. mid-stream permission-mode notices) strictly AFTER assistant.message committed.
    flushPostBatchQueue(entry);

    const { message, completed } = written.result;
    const topic = sessionTopic(sessionId);
    if (message !== undefined) {
      const item = completedAssistantItem(entry.item, message);
      notifyHistoryItem(rpc, topic, "item/completed", { sessionId, seq: message.seq, turnId, item });
    }
    const turn = completedTurn(entry.turn, completed);
    rpc.notifyTopic(topic, "turn/completed", { sessionId, seq: completed.seq, turn });
    rpc.notify("session/updated", { session: summaryOf(written.summary) });
    emitSessionStats(sessionId);
    emitContextUsageIfActive(sessionId, written.summary);
    entry.settle.resolve();

    // When a turn is stopped or fails, retain pending queued items in paused state so they stay visible for
    // manual send/edit/delete and NEVER auto-fire out of order after the user sends a fresh direct message (`[P0-09]`).
    if (turn.status !== "completed" || entry.interruptReason !== undefined) {
      if (store.pauseQueue(sessionId)) {
        rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
      }
    }

    const nextQueued =
      turn.status === "completed" && entry.interruptReason === undefined ? store.peekNextQueued(sessionId) : undefined;
    const hasQueuedMessages = nextQueued !== undefined;

    if (
      written.summary.kind !== "subagent" &&
      turn.status === "completed" &&
      entry.interruptReason === undefined &&
      !hasQueuedMessages
    ) {
      maybeScheduleWarmPrecompaction(sessionId);
      if (
        entry.pendingRequest !== undefined &&
        entry.pendingCacheRetention !== undefined &&
        entry.lastSettledPromptTokens !== undefined
      ) {
        cacheWarmer.arm({
          sessionId,
          request: entry.pendingRequest,
          promptTokens: entry.lastSettledPromptTokens,
          cacheRetention: entry.pendingCacheRetention,
        });
      }
    }
    entry.pendingRequest = undefined;

    try {
      options.onTurnCompleted?.({
        sessionId,
        turnId,
        cwd: entry.cwd,
        projectId: entry.projectId,
        status: completion.status,
        summary: written.summary,
        hasQueuedMessages,
      });
    } catch (error) {
      options.error("onTurnCompleted listener failed", { sessionId, turnId, error });
    }

    if (turn.status === "completed") {
      try {
        options.onCompleted(sessionId, step);
      } catch (error) {
        options.error("onCompleted listener failed", { sessionId, turnId, error });
      }
      // Auto-drain next `queue` message ONLY after a clean, un-interrupted completion.
      // Peek first and delete ONLY AFTER `start()` succeeds so failed validation never loses the queued message!
      if (nextQueued !== undefined) {
        if (options.startQueuedTurn !== undefined) {
          options.startQueuedTurn(sessionId, nextQueued);
        } else {
          const live = store.getQueuedMessage(sessionId, nextQueued.id);
          if (live !== undefined && queuedMessageMatchesVersion(live, nextQueued)) {
            try {
              start(sessionId, {
                text: live.text,
                ...(live.attachments === undefined ? {} : { attachments: live.attachments }),
                delivery: "queue",
                ...(live.actor === undefined ? {} : { actor: live.actor }),
                consumeQueued: live,
              });
              rpc.notify("session/queueUpdated", { sessionId, messages: store.listQueue(sessionId) });
            } catch (error) {
              options.error("failed to start queued turn", { sessionId, error });
            }
          }
        }
      }
    }
  }

  const DEFAULT_MAX_STEPS_PER_TURN = 200;
  const MAX_OVERFLOW_COMPACTIONS = 2;

  // Main multi-step loop for one turn. Never rejects; top-level try/catch/finally prevents stuck turns.
  async function runLoop(
    entry: RunningTurn,
    initialStream: AsyncIterable<ModelStreamEvent> | undefined,
    deferredFirstStep?: {
      step: StepSnapshot;
      stepSignal: AbortSignal;
      declaredTools: ModelToolDefinition[];
      lockedPrompt: string | undefined;
      lockedParts: readonly string[] | undefined;
      cacheKey: string;
      imageIds: readonly ResourceId[];
      retryOf?: TurnId | undefined;
      needsPreflightCompaction: boolean;
      hasPreTurnSteer: boolean;
      firstKeptSeq: number;
    },
  ): Promise<void> {
    const repeatTracker = createRepeatToolTracker();
    const maxSteps = Math.max(1, options.maxStepsPerTurn ?? DEFAULT_MAX_STEPS_PER_TURN);
    let stepCount = 0;
    let currentStream: AsyncIterable<ModelStreamEvent> | undefined = initialStream;
    let overflowCompactions = 0;
    let stopHookActive = false;

    try {
      // F-P1-10 & F-P2-38: Drain pre-turn steers (arrived during `startingTurns`) and run deferred preflight compaction
      // BEFORE persisting `step.started` so step 1 includes the steer cleanly without skipping step-1 tools.
      if (deferredFirstStep !== undefined) {
        if (deferredFirstStep.hasPreTurnSteer) {
          await drainSteerIntoTurn(entry);
          if (entry.interruptReason !== undefined) {
            await safeFinishTurn(entry, undefined, { status: "interrupted", interruptReason: entry.interruptReason });
            return;
          }
          resetRepeatToolTracker(repeatTracker);
        }
        if (deferredFirstStep.needsPreflightCompaction) {
          entry.preflightCompactionStep = deferredFirstStep.step.stepId;
          await tryAutoCompact(entry, "threshold", deferredFirstStep.firstKeptSeq);
          if (entry.interruptReason !== undefined) {
            await safeFinishTurn(entry, undefined, { status: "interrupted", interruptReason: entry.interruptReason });
            return;
          }
        }
        const stepWrite = store.write(entry.sessionId, now(), (append) =>
          append({ type: "step.started", turnId: entry.turn.id, body: deferredFirstStep.step }),
        );
        const stepEvt = stepWrite.result;
        const startedItem = startedAssistantItem(stepEvt);
        entry.item = { ...startedItem, blocks: [] };
        notifyHistoryItem(rpc, sessionTopic(entry.sessionId), "item/started", {
          sessionId: entry.sessionId,
          seq: stepEvt.seq,
          turnId: entry.turn.id,
          item: startedItem,
        });
        currentStream = dispatchStepStream({
          entry,
          step: deferredFirstStep.step,
          stepSignal: deferredFirstStep.stepSignal,
          declaredTools: deferredFirstStep.declaredTools,
          lockedPrompt: deferredFirstStep.lockedPrompt,
          lockedParts: deferredFirstStep.lockedParts,
          cacheKey: deferredFirstStep.cacheKey,
          imageIds: deferredFirstStep.imageIds,
          retryOf: deferredFirstStep.retryOf,
          firstKeptSeq: deferredFirstStep.firstKeptSeq,
          getEvents: () => store.events(entry.sessionId).filter((e) => e.seq <= stepEvt.seq),
        });
      }

      while (currentStream !== undefined) {
        stepCount += 1;
        entry.inStreamingStep = true;
        const { output, completionStatus } = await consumeOneStep(entry, currentStream);
        entry.inStreamingStep = false;
        currentStream = undefined;

        // Bounded emergency auto-compaction on `model.context_overflow` (F-P1-12):
        // Allows up to 2 attempts so Attempt 1 compacts older turns while Attempt 2 can split an oversized active turn!
        if (
          output.outcome === "failed" &&
          output.error?.code === "model.context_overflow" &&
          overflowCompactions < MAX_OVERFLOW_COMPACTIONS &&
          entry.preflightCompactionStep !== entry.step.stepId &&
          entry.interruptReason === undefined
        ) {
          const prevBoundary = activeWindowBoundarySeq(store.events(entry.sessionId));
          overflowCompactions += 1;
          persistAssistantStep(entry, output, { flushPostBatch: true, includeCacheBreak: false });
          const compacted = await tryAutoCompact(entry, "overflow");
          if (entry.interruptReason !== undefined) {
            await safeFinishTurn(entry, undefined, { status: "interrupted", interruptReason: entry.interruptReason });
            return;
          }
          const nextBoundary = activeWindowBoundarySeq(store.events(entry.sessionId));
          if (compacted && nextBoundary > prevBoundary) {
            const nextStream = await tryBeginNextStep(entry, "failed to resume step after overflow compaction");
            if (nextStream === null) return;
            currentStream = nextStream;
            continue;
          }
          await safeFinishTurn(entry, undefined, { status: "failed" });
          return;
        }

        const toolCalls = output.blocks.filter((block): block is ToolCallBlock => block.type === "toolCall");

        // Mid-turn steer preempted this LLM step immediately: settle any partial non-tool output,
        // skip tool execution, drain the steer message straight into the timeline, and open the next step!
        if (completionStatus === "steered" && entry.interruptReason === undefined) {
          entry.steerPreempted = false;
          const safeBlocks = output.blocks.filter((block) => block.type !== "toolCall");
          let settledOutput: AssistantOutput;
          if (safeBlocks.length !== output.blocks.length || output.outcome !== "completed") {
            const { replay: _replay, error: _err, ...rest } = output;
            settledOutput = { ...rest, blocks: safeBlocks, outcome: "interrupted" };
          } else {
            settledOutput = output;
          }
          persistAssistantStep(entry, settledOutput, { flushPostBatch: true, includeCacheBreak: true });
          await tryAutoCompact(entry, "threshold");
          if (entry.interruptReason !== undefined) {
            await safeFinishTurn(entry, undefined, { status: "interrupted", interruptReason: entry.interruptReason });
            return;
          }
          const continuationContexts = entry.pendingContinuationContexts
            .splice(0)
            .filter((msg) => msg.isPending?.() !== false);
          appendContextMessages(entry, continuationContexts);
          const steerDrained = await drainSteerIntoTurn(entry);
          if (steerDrained) resetRepeatToolTracker(repeatTracker);
          if (entry.interruptReason !== undefined) {
            await safeFinishTurn(entry, undefined, { status: "interrupted", interruptReason: entry.interruptReason });
            return;
          }
          if (!steerDrained && continuationContexts.length === 0 && settledOutput.outcome === "completed") {
            await safeFinishTurn(entry, undefined, { status: "completed" });
            return;
          }
          const nextStream = await tryBeginNextStep(entry, "failed to start steered next agent step");
          if (nextStream === null) return;
          currentStream = nextStream;
          continue;
        }

        // Non-completed outcomes (`failed`, `interrupted`, or `truncated`) or interrupt requested: NEVER execute tool calls.
        if (output.outcome !== "completed" || entry.interruptReason !== undefined) {
          let finalOutput = output;
          let completion: EventOf<"turn.completed">["body"];
          if (entry.interruptReason !== undefined && output.outcome === "completed" && toolCalls.length > 0) {
            // User/shutdown interrupted right as a tool-call step finished: never replay unexecuted tool calls!
            const { replay: _replay, ...rest } = output;
            finalOutput = { ...rest, outcome: "interrupted" };
            completion = { status: "interrupted", interruptReason: entry.interruptReason };
          } else if (
            (completionStatus === "interrupted" || output.outcome === "interrupted") &&
            entry.interruptReason !== undefined
          ) {
            completion = { status: "interrupted", interruptReason: entry.interruptReason };
          } else {
            completion = { status: completionStatus === "failed" ? "failed" : "completed" };
          }
          await safeFinishTurn(entry, finalOutput, completion);
          return;
        }

        let pendingStopBlock: { reason: string; source: string } | undefined;
        let endedTextOnlyStep = false;

        if (toolCalls.length === 0) {
          endedTextOnlyStep = true;
          // Check if mid-turn Steer or async subagent completion arrived while the model generated its final response.
          let hasSteer = store.listQueue(entry.sessionId, "steer", { excludePaused: true }).length > 0;
          let hasContinuation = entry.pendingContinuationContexts.some((msg) => msg.isPending?.() !== false);
          if (!hasSteer && !hasContinuation && !stopHookActive) {
            const gates = options.getStopGates?.() ?? [];
            for (const gate of gates) {
              if (entry.interruptReason !== undefined || entry.controller.signal.aborted) break;
              try {
                const verdict = await gate({
                  sessionId: entry.sessionId,
                  turnId: entry.turn.id,
                  cwd: entry.cwd,
                  projectId: entry.projectId,
                  stopHookActive,
                  signal: entry.controller.signal,
                });
                if (entry.interruptReason !== undefined || entry.controller.signal.aborted) break;
                if (verdict?.block === true) {
                  pendingStopBlock = {
                    reason: verdict.reason?.trim() || "Stop hook requested continuation before finishing the turn.",
                    source: verdict.source ?? "hook:Stop",
                  };
                  break;
                }
              } catch (error) {
                options.error("stop gate hook failed", { sessionId: entry.sessionId, turnId: entry.turn.id, error });
              }
            }
          }
          // Re-check interrupt, steer, and async subagent deliveries AFTER awaiting Stop gates!
          if (entry.interruptReason !== undefined) {
            await safeFinishTurn(entry, output, { status: "interrupted", interruptReason: entry.interruptReason });
            return;
          }
          hasSteer = store.listQueue(entry.sessionId, "steer", { excludePaused: true }).length > 0;
          hasContinuation = entry.pendingContinuationContexts.some((msg) => msg.isPending?.() !== false);
          if (!hasSteer && !hasContinuation && pendingStopBlock === undefined) {
            await safeFinishTurn(entry, output, { status: "completed" });
            return;
          }
          // Persist this step's assistant message; threshold compaction runs BEFORE injecting Stop/Subagent/Steer!
          persistAssistantStep(entry, output, { flushPostBatch: true, includeCacheBreak: true });
          if (pendingStopBlock !== undefined) {
            stopHookActive = true;
          }
        } else {
          // Persist assistant message containing tool calls before running the tool batch.
          const writtenMsg = persistAssistantStep(entry, output, { flushPostBatch: false, includeCacheBreak: true });
          emitContextUsageIfActive(entry.sessionId, writtenMsg.summary);

          await executeToolBatch(entry, toolCalls, repeatTracker);

          if (entry.interruptReason !== undefined) {
            await safeFinishTurn(entry, undefined, { status: "interrupted", interruptReason: entry.interruptReason });
            return;
          }
        }

        // Proactive auto-compaction check BEFORE injecting Stop feedback, subagent receipts, or Steer messages
        // so fresh continuation instructions stay verbatim after any compaction boundary!
        const compactedAtThreshold = await tryAutoCompact(entry, "threshold");
        if (!compactedAtThreshold && entry.interruptReason === undefined) {
          maybeScheduleWarmPrecompaction(entry.sessionId);
        }

        if (entry.interruptReason !== undefined) {
          await safeFinishTurn(entry, undefined, { status: "interrupted", interruptReason: entry.interruptReason });
          return;
        }

        const continuationContexts = entry.pendingContinuationContexts
          .splice(0)
          .filter((msg) => msg.isPending?.() !== false);
        appendContextMessages(entry, [
          ...(pendingStopBlock === undefined
            ? []
            : [{ source: pendingStopBlock.source, text: pendingStopBlock.reason }]),
          ...continuationContexts,
        ]);

        // Drain any Steer messages that arrived during step/tool/compaction before calling the model again.
        const steerDrained = await drainSteerIntoTurn(entry);
        if (steerDrained) resetRepeatToolTracker(repeatTracker);

        if (entry.interruptReason !== undefined) {
          await safeFinishTurn(entry, undefined, { status: "interrupted", interruptReason: entry.interruptReason });
          return;
        }

        // If this was a text-only step and the only reason to continue was a Steer message that a hook blocked,
        // finish cleanly instead of starting a redundant model step with no new input.
        if (endedTextOnlyStep && pendingStopBlock === undefined && continuationContexts.length === 0 && !steerDrained) {
          await safeFinishTurn(entry, undefined, { status: "completed" });
          return;
        }

        // Hard step ceiling guard (F-P1-13): prevent runaway tool/retry loops from burning unbounded tokens.
        if (stepCount >= maxSteps) {
          options.info?.("turn reached maximum step ceiling; stopping loop", {
            sessionId: entry.sessionId,
            turnId: entry.turn.id,
            stepCount,
            maxSteps,
          });
          appendContextMessages(entry, [
            {
              source: "step-limit",
              text: `Turn stopped after reaching the maximum limit of ${maxSteps} steps.`,
            },
          ]);
          await safeFinishTurn(entry, undefined, { status: "failed" });
          return;
        }

        // Start the next model step in the loop.
        const nextStream = await tryBeginNextStep(entry, "failed to start next agent step");
        if (nextStream === null) return;
        currentStream = nextStream;
      }
    } catch (error) {
      options.error("unexpected turn loop failure", { sessionId: entry.sessionId, turnId: entry.turn.id, error });
      if (turns.get(entry.sessionId) === entry && entry.pendingSave === undefined) {
        await safeFinishTurn(entry, undefined, { status: "failed" });
      }
    } finally {
      entry.inStreamingStep = false;
      entry.inToolBatch = false;
      entry.finishing = true;
      entry.postBatchQueue.length = 0;
      entry.pendingContinuationContexts.length = 0;
      if (turns.get(entry.sessionId) === entry && entry.pendingSave === undefined) {
        turns.delete(entry.sessionId);
        entry.settle.resolve();
      }
    }
  }

  async function end(entry: RunningTurn, reason: Exclude<InterruptReason, "host_restarted">): Promise<void> {
    if (entry.pendingSave !== undefined) {
      entry.pendingSave();
      return;
    }
    if (entry.interruptReason === undefined) {
      entry.interruptReason = reason;
      entry.controller.abort();
    }
    await entry.ended;
  }

  return {
    start,
    validateReplay(sessionId, attachments) {
      const summary = store.requireSummary(sessionId);
      const { model } = resolveStepConfig(sessionId, summary);
      if (attachments?.some((file) => file.kind === "image") && !model.input.includes("image")) {
        throw turnError(TurnErrorCode.imagesUnsupported, "the selected model does not support image inputs", {
          sessionId,
          modelId: model.id,
        });
      }
      resolveWorkspaceDir(sessionId, summary);
    },
    async interrupt(sessionId, turnId) {
      store.requireSummary(sessionId);
      const entry = turns.get(sessionId);
      if (entry === undefined || entry.turn.id !== turnId) {
        throw store.hasTurn(sessionId, turnId)
          ? turnError(TurnErrorCode.notRunning, "the turn has ended", { sessionId, turnId })
          : turnError(TurnErrorCode.notFound, "the session has no such turn", { sessionId, turnId });
      }
      await end(entry, "user");
    },
    async stop(sessionId, reason = "user") {
      const entry = turns.get(sessionId);
      if (entry !== undefined) await end(entry, reason);
    },
    has: (sessionId) => turns.has(sessionId),
    runningIds: () => [...turns.keys()],
    enqueuePostBatch(sessionId, fn) {
      const entry = turns.get(sessionId);
      if (entry === undefined || (!entry.inToolBatch && !entry.inStreamingStep)) return false;
      entry.postBatchQueue.push(fn);
      return true;
    },
    enqueuePostStepContext(sessionId, ctxMsg) {
      const entry = turns.get(sessionId);
      if (entry === undefined || entry.finishing || entry.interruptReason !== undefined) return false;
      entry.pendingContinuationContexts.push(ctxMsg);
      return true;
    },
    notifySteer(sessionId) {
      const entry = turns.get(sessionId);
      if (entry === undefined || entry.finishing || entry.interruptReason !== undefined) return;
      if (!entry.steerController.signal.aborted) {
        entry.steerController.abort();
      }
      if (entry.inStreamingStep) {
        entry.steerPreempted = true;
        if (!entry.stepController.signal.aborted) {
          entry.stepController.abort();
        }
      }
    },
    running(sessionId) {
      const entry = turns.get(sessionId);
      if (entry === undefined) return undefined;
      const item = structuredClone(entry.item);
      const tools = [...entry.runningTools.values()].map((tool) => structuredClone(tool));
      return { turnId: entry.turn.id, item, items: [item, ...tools] };
    },
    clearCacheState,
    disposeCacheWarmer() {
      cacheWarmer.dispose();
    },
    rewindAfter(sessionId, throughTurnId, onCommit) {
      if (options.isCompacting?.(sessionId) === true) {
        throw new SokamiError(SessionErrorCode.compactionRunning, "cannot rewind while a compaction is running", {
          details: { sessionId, turnId: throughTurnId },
        });
      }
      if (turns.has(sessionId)) {
        throw turnError(TurnErrorCode.alreadyRunning, "cannot rewind while a turn is running", {
          sessionId,
          turnId: throughTurnId,
        });
      }
      store.requireSummary(sessionId);
      const rawEvents = store.events(sessionId);
      const { removedTurnIds, firstRemovedTurnId, keepThroughSeq } = planRewind(sessionId, throughTurnId, rawEvents);

      const time = now();
      const written = store.write(sessionId, time, (append) => {
        const event = append({
          type: "session.rewound",
          turnId: null,
          body: { fromTurnId: firstRemovedTurnId, keepThroughSeq },
        });
        onCommit?.();
        return event;
      });
      const rewindSeq = written.result.seq;
      cacheWarmer.cancel(sessionId);
      cancelPrecompaction(sessionId);
      lastStepFingerprints.delete(sessionId);

      const postEvents = store.events(sessionId);
      const folded = foldContent(sessionId, postEvents, undefined, {
        resolveModelName: (id) => models.getModel(id)?.name,
      });
      rpc.notifyTopic(sessionTopic(sessionId), "session/rewound", {
        sessionId,
        seq: rewindSeq,
        fromTurnId: firstRemovedTurnId,
        removedTurnIds,
        ...notificationTimeline(folded),
        ...(folded.forkedFrom === undefined ? {} : { inheritedTurns: folded.forkedFrom.inheritedTurns }),
        todos: folded.todos ?? null,
      });
      rpc.notify("session/updated", { session: summaryOf(written.summary) });
      emitSessionStats(sessionId);
      emitContextUsageIfActive(sessionId, written.summary);
      return { removedTurnIds, seq: rewindSeq };
    },
    async shutdown() {
      cacheWarmer.dispose();
      for (const sessionId of [...precomputedCompactions.keys()]) {
        cancelPrecompaction(sessionId, "shutdown");
      }
      lastStepFingerprints.clear();
      const waiting: Promise<unknown>[] = [...inflightPrecompactions];
      for (const entry of [...turns.values()]) {
        waiting.push(end(entry, "host_shutdown").catch(() => {}));
      }
      await Promise.allSettled(waiting);
    },
  };
}

function turnError(code: TurnErrorCode, message: string, details: Record<string, string | null>): SokamiError {
  return new SokamiError(code, message, { details });
}

function retriedText(sessionId: SessionId, events: readonly SessionEvent[], turnId: TurnId): string {
  for (const event of events) {
    if (event.type === "user.message" && event.turnId === turnId) return event.body.text;
  }
  throw new Error(`Session ${sessionId}: turn ${turnId} has no user message`);
}

function retriedAttachments(
  _sessionId: SessionId,
  events: readonly SessionEvent[],
  turnId: TurnId,
): UserAttachment[] | undefined {
  for (const event of events) {
    if (event.type === "user.message" && event.turnId === turnId) return event.body.attachments;
  }
  return undefined;
}

function retriedActor(events: readonly SessionEvent[], turnId: TurnId): UserMessageActor | undefined {
  for (const event of events) {
    if (event.type === "user.message" && event.turnId === turnId) return event.body.actor;
  }
  return undefined;
}

/** Preserves turn-scoped pre-user-message contexts (e.g. `skill:*`, `hook:UserPromptSubmit`) when retrying a turn. */
function retriedExtraContexts(
  events: readonly SessionEvent[],
  turnId: TurnId,
): Array<{ source: string; text: string }> {
  const out: Array<{ source: string; text: string }> = [];
  for (const event of events) {
    if (event.turnId !== turnId) continue;
    if (event.type === "user.message") break;
    if (event.type === "context.message" && event.body.source !== "session-reference") {
      out.push({ source: event.body.source, text: event.body.text });
    }
  }
  return out;
}

function fold(item: AssistantMessageItem, event: ItemDelta): void {
  if (event.type === "tool.delta" || event.type === "tool.phase") return;
  if (event.type === "retrying") {
    item.retrying = {
      attempt: event.attempt,
      maxAttempts: event.maxAttempts,
      delayMs: event.delayMs,
      retryAt: event.retryAt,
      errorCode: event.errorCode,
    };
    return;
  }
  delete item.retrying;
  if (event.type === "block.end") {
    item.blocks[event.index] = event.block;
    return;
  }
  if (event.type === "toolcall.start") {
    item.blocks[event.index] = { type: "toolCall", id: event.id, name: event.name, arguments: {} };
    return;
  }
  if (event.type === "toolcall.delta") {
    return;
  }
  if (event.type !== "text.delta" && event.type !== "thinking.delta") {
    return;
  }
  const type = event.type === "text.delta" ? "text" : "thinking";
  const current = item.blocks[event.index];
  const prevText = current !== undefined && current.type === type ? current.text : "";
  item.blocks[event.index] = { type, text: prevText + event.text };
}

function brokenEnd(entry: RunningTurn): { output: AssistantOutput; completion: EventOf<"turn.completed">["body"] } {
  const blocks = structuredClone(entry.item.blocks);
  const reason = entry.interruptReason;
  if (reason !== undefined) {
    return {
      output: { blocks, outcome: "interrupted" },
      completion: { status: "interrupted", interruptReason: reason },
    };
  }
  return {
    output: {
      blocks,
      outcome: "failed",
      error: { code: "model.unknown", message: "Model stream violated its contract" },
    },
    completion: { status: "failed" },
  };
}
