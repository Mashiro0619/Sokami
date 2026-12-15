import { previewCompaction } from "./timeline.ts";
// Auto & Manual Context Compaction:
// - Dual summary mode:
//   1. `prefix_replay` when compacting with the session's own model and safely below window capacity
//      (reuses Prompt Cache with matching system prompt, last declared tools, hydrated images, root `cacheKey`,
//      and omitted `toolChoice` on attempt 1 — falling back to `toolChoice: "none"` only if the model calls a tool).
//   2. `serialized_transcript` on `overflow`, dedicated auxiliary model, smaller context window, or near-limit input
//      (token-bounded via `estimateTextTokens` so CJK transcripts never overflow).
// - Preserves current user question on `overflow` when prior history exists, cumulatively tracks files,
//   and persists full metadata + `usage` in immutable `compaction.requested` / `compaction.completed` events.

import { type ModelId, newId, type ResourceId, type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type {
  AssistantOutput,
  ModelImagePart,
  ModelMessage,
  ModelProtocol,
  ModelToolDefinition,
  ModelToolTimelineEntry,
  ModelUsage,
  ReasoningLevel,
} from "@sokami/host-models/protocol";
import type { RpcService } from "@sokami/host-rpc";
import {
  historyMessages,
  historyProjection,
  lastDeclaredTools,
  latestSystemSnapshot,
  resolveSessionCacheKey,
} from "./build-request.ts";
import {
  activeWindowBoundarySeq,
  collectTrackedFiles,
  estimateMessageTokens,
  estimateTextTokens,
  latestUsageAnchorFloorSeq,
  splitTextByTokens,
} from "./context-inspector.ts";
import type { SessionEvent } from "./events.ts";
import { foldSessionTodos, projectActiveEvents, sessionTopic } from "./fold-events.ts";
import {
  type CompactionEntry,
  type CompactionMode,
  type CompactionTrigger,
  SessionErrorCode,
  type SessionTodoState,
  TurnErrorCode,
} from "./protocol.ts";
import { hasSessionStatsActivity } from "./stats.ts";
import type { SessionStore } from "./store.ts";

const DEFAULT_FALLBACK_COMPACTION_PROMPT = [
  "Summarize the conversation so far into a concise engineering checkpoint with sections:",
  "## Goal & Requirements",
  "## Progress & Completed Work",
  "## Key Technical Context",
  "## Pending Next Steps",
  "Preserve exact file paths, symbol names, commands, and verified results verbatim.",
].join("\n");

function isAfterFork(events: readonly SessionEvent[]): boolean {
  let lastForkSeq = 0;
  let lastTurnStartedSeq = 0;
  for (const evt of events) {
    if (evt.type === "session.forked") lastForkSeq = evt.seq;
    else if (evt.type === "turn.started") lastTurnStartedSeq = evt.seq;
  }
  return lastForkSeq > 0 && lastTurnStartedSeq < lastForkSeq;
}

export function formatActiveTodosFooter(todos: SessionTodoState | undefined): string {
  if (todos === undefined || todos.todos.length === 0) return "";
  if (todos.todos.every((item) => item.status === "completed")) return "";
  const lines = todos.todos.map((item) => {
    if (item.status === "completed") return `- [x] ${item.content}`;
    if (item.status === "in_progress") return `- [~] ${item.content} (in progress)`;
    return `- [ ] ${item.content}`;
  });
  return [
    "Active todo checklist (preserve exact remaining items and statuses in Pending Next Steps):",
    ...(todos.explanation !== undefined ? [`Note: ${todos.explanation}`] : []),
    ...lines,
  ].join("\n");
}

function formatFileListFooter(tracked: {
  readonly readFiles: readonly string[];
  readonly modifiedFiles: readonly string[];
}): string {
  return [
    tracked.readFiles.length > 0 ? `Files read so far:\n${tracked.readFiles.map((f) => `- ${f}`).join("\n")}` : "",
    tracked.modifiedFiles.length > 0
      ? `Files modified so far:\n${tracked.modifiedFiles.map((f) => `- ${f}`).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function resolveCompactionReasoning(
  explicitReasoning: ReasoningLevel | null | undefined,
  sessionReasoning: ReasoningLevel,
  supportedLevels: readonly ReasoningLevel[],
  isPrefixReplay: boolean,
): ReasoningLevel {
  const explicit = explicitReasoning ?? null;
  if (explicit !== null) {
    return explicit !== "off" && supportedLevels.includes(explicit) ? explicit : "off";
  }
  return isPrefixReplay && (sessionReasoning === "off" || supportedLevels.includes(sessionReasoning))
    ? sessionReasoning
    : "off";
}

async function hydrateReplayProjection(
  deps: Pick<RunCompactionDeps, "hydrateImages" | "resolveBlobPath">,
  eventsToSummarize: readonly SessionEvent[],
  windowFloorSeq: number,
  targetModelSupportsImage: boolean,
  fallback: ReturnType<typeof historyProjection>,
  signal: AbortSignal,
): Promise<ReturnType<typeof historyProjection> | null> {
  if (deps.hydrateImages === undefined || !targetModelSupportsImage) return fallback;
  const imageIds = new Set<ResourceId>();
  for (const evt of eventsToSummarize) {
    if (evt.seq <= windowFloorSeq) continue;
    if (evt.type === "user.message" && evt.body.attachments !== undefined) {
      for (const att of evt.body.attachments) {
        if (att.kind === "image" && !evt.body.missingResourceIds?.includes(att.resourceId))
          imageIds.add(att.resourceId);
      }
    }
  }
  if (imageIds.size === 0) return fallback;
  const imageParts = await deps.hydrateImages([...imageIds], signal);
  if (signal.aborted) return null;
  return historyProjection(eventsToSummarize, undefined, {
    imageParts,
    ...(deps.resolveBlobPath === undefined ? {} : { resolveBlobPath: deps.resolveBlobPath }),
  });
}

async function streamCompactionSummary(
  models: RunCompactionDeps["models"],
  params: {
    modelId: ModelId;
    maxOutputTokens: number;
    protocol: ModelProtocol;
    system: string;
    systemParts?: readonly string[];
    messages: ModelMessage[];
    tools?: ModelToolDefinition[];
    toolTimeline?: ModelToolTimelineEntry[];
    cacheKey?: string;
    reasoning: ReasoningLevel;
    allowNoToolFallback: boolean;
  },
  signal: AbortSignal,
): Promise<{ output: AssistantOutput | undefined; totalUsage: ModelUsage | undefined }> {
  const invoke = async (forceNoTools: boolean): Promise<AssistantOutput | undefined> => {
    let result: AssistantOutput | undefined;
    const stream = models.stream(
      {
        modelId: params.modelId,
        protocol: params.protocol,
        system: params.system,
        ...(params.systemParts !== undefined && params.systemParts.length >= 2
          ? { systemParts: [...params.systemParts] }
          : {}),
        messages: params.messages,
        // Keep `toolChoice` omitted on attempt 1 so Anthropic's `messages` prompt cache stays warm;
        // fall back to `toolChoice: "none"` only if the response includes tool calls.
        ...(params.tools !== undefined
          ? forceNoTools
            ? { tools: params.tools, toolChoice: "none" as const }
            : { tools: params.tools }
          : {}),
        ...(params.toolTimeline !== undefined && params.toolTimeline.length >= 2
          ? { toolTimeline: params.toolTimeline }
          : {}),
        ...(params.cacheKey !== undefined && params.cacheKey !== "" ? { cacheKey: params.cacheKey } : {}),
        reasoning: params.reasoning,
        maxOutputTokens: Math.min(4096, params.maxOutputTokens),
      },
      signal,
    );
    for await (const event of stream) {
      if (event.type === "end") {
        result = event.output;
        break;
      }
    }
    return result;
  };
  let output = await invoke(false);
  let totalUsage = output?.usage;
  const needsFallback =
    params.allowNoToolFallback &&
    params.tools !== undefined &&
    !signal.aborted &&
    output?.outcome === "completed" &&
    output.blocks.some((b) => b.type === "toolCall");
  if (needsFallback) {
    const retryOutput = await invoke(true);
    totalUsage = mergeCompactionUsage(totalUsage, retryOutput?.usage);
    output = retryOutput;
  }
  return { output, totalUsage };
}

function notifyCompactionAndStats(
  rpc: RunCompactionDeps["rpc"],
  store: SessionStore,
  sessionId: SessionId,
  compaction: CompactionEntry,
  hasUsage: boolean,
): void {
  const topic = sessionTopic(sessionId);
  rpc.notifyTopic(topic, "session/compactionUpdated", { sessionId, compaction: previewCompaction(compaction) });
  if (hasUsage) {
    const stats = store.history.stats(sessionId);
    if (hasSessionStatsActivity(stats)) {
      rpc.notifyTopic(topic, "session/statsUpdated", { sessionId, stats });
    }
  }
}

/** Serialize complete messages. Only split inside a message if it exceeds one request. */
export function* transcriptBatches(messages: readonly ModelMessage[], maxTokens: number): Generator<string> {
  if (maxTokens < 2) throw new Error("No context space for a compaction transcript");
  let batch = "";
  let used = 0;
  for (const msg of messages) {
    let text: string;
    if (msg.role === "user") {
      const images = msg.images?.length ? `\n[${msg.images.length} image(s)]` : "";
      text = `### USER\n${msg.text}${images}`;
    } else if (msg.role === "assistant") {
      const parts = msg.output.blocks.flatMap((block) => {
        if (block.type === "text") return [block.text];
        if (block.type === "toolCall") return [`[call ${block.name}(${JSON.stringify(block.arguments)})]`];
        return [];
      });
      if (parts.length === 0) continue;
      text = `### ASSISTANT\n${parts.join("\n")}`;
    } else {
      const body = msg.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      text = `### TOOL RESULT (${msg.toolName}${msg.isError ? " ERROR" : ""})\n${body}`;
    }
    const cost = estimateTextTokens(text);
    if (batch && used + 1 + cost > maxTokens) {
      yield batch;
      batch = "";
      used = 0;
    }
    if (cost > maxTokens) {
      yield* splitTextByTokens(text, maxTokens);
      continue;
    }
    used += (batch ? 1 : 0) + cost;
    batch += (batch ? "\n\n" : "") + text;
  }
  if (batch) yield batch;
}

export interface RunCompactionDeps {
  store: SessionStore;
  models: Pick<ModelService, "getModel" | "getProvider" | "resolveProtocols" | "resolveEffectiveBaseUrl" | "stream">;
  rpc: Pick<RpcService, "notifyTopic">;
  now: () => number;
  getCompactionPrompt: (projectId: ReturnType<SessionStore["requireSummary"]>["projectId"]) => string;
  getFallbackSystemPrompt: (events: readonly SessionEvent[]) => string;
  getTools: () => readonly ModelToolDefinition[];
  resolveBlobPath?: (resourceId: ResourceId) => string | undefined;
  hydrateImages?: (
    imageIds: readonly ResourceId[],
    signal?: AbortSignal,
  ) => Promise<ReadonlyMap<ResourceId, ModelImagePart>>;
}

/** Reusable warm `prefix_replay` summary prepared in the background before hitting the hard threshold. */
export interface PrecomputedCompaction {
  readonly upToSeq: number;
  readonly summary: string;
  readonly readFiles: string[];
  readonly modifiedFiles: string[];
  readonly promptUsed: string;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly usage?: ModelUsage;
  readonly modelId: ModelId;
  readonly protocol: ModelProtocol;
  readonly createdAt: number;
}

export interface RunCompactionInput {
  sessionId: SessionId;
  trigger: CompactionTrigger;
  instructions?: string;
  compactionModelId: ModelId | null;
  /** Optional explicit reasoning override (`null` / omitted = `summary.reasoning` on `prefix_replay`, `"off"` otherwise). */
  compactionReasoning?: ReasoningLevel | null;
  /** Optional stable prompt-cache key (defaults to resolved root session ID on `prefix_replay`). */
  cacheKey?: string;
  signal?: AbortSignal;
  /** Current running turn ID when auto-compacting mid-turn (used to preserve the active user question on overflow). */
  activeTurnId?: TurnId;
  /** Optional `firstKeptSeq` override. */
  firstKeptSeq?: number;
  /** Optional warm background summary ready for immediate commit on `threshold` auto-compaction (`firstKeptSeq = upToSeq + 1`). */
  precomputed?: PrecomputedCompaction;
}

function summaryPrompt(configured: string, maxOutputTokens: number): string {
  const prompt = configured.trim() || DEFAULT_FALLBACK_COMPACTION_PROMPT;
  if (maxOutputTokens > 1024) return prompt;
  const target = Math.max(1, Math.floor(maxOutputTokens / 3));
  return `${prompt}\n\nThe entire response has a hard limit of ${maxOutputTokens} tokens including reasoning. Aim for ${target} tokens of summary. Keep each section to one short line. Describe repeated input once instead of reproducing it.`;
}

const NO_TOOLS_COMPACTION_NOTICE =
  "Important: Do NOT invoke any tools. Reply directly with the Markdown checkpoint summary text only.";

function extractSummaryText(output: AssistantOutput | undefined): string {
  if (output?.outcome !== "completed" || output.blocks.some((block) => block.type === "toolCall")) return "";
  return output.blocks
    .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function mergeCompactionUsage(a: ModelUsage | undefined, b: ModelUsage | undefined): ModelUsage | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const reasoning = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    ...(a.reasoningTokens !== undefined || b.reasoningTokens !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

function findLastTurnId(events: readonly SessionEvent[]) {
  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i];
    if (evt !== undefined && evt.turnId !== null) return evt.turnId;
  }
  return null;
}

/** Target recent tail token budget kept verbatim on multi-turn `threshold`/`manual` compaction (F-P1-12, Pi parity). */
export const KEEP_RECENT_COMPACTION_TOKENS = 20_000;

/**
 * Picks a safe `firstKeptSeq` boundary (F-P1-12):
 * - If caller supplied explicit `firstKeptSeq`, honors it verbatim.
 * - On `overflow` during an active turn:
 *   1. Keeps the active turn's `user.message` when earlier active-window history exists AND the active turn itself
 *      fits comfortably below context capacity (so Turn 2 Step 1 overflow compacts Turn 1 and preserves Turn 2 verbatim).
 *   2. Otherwise (oversized single active turn, or 2nd overflow retry after older turns were already compacted),
 *      splits safely inside the active turn at a `step.started` boundary (never separating `tool.call` from
 *      `tool.result`), or summarizes the full overflowing turn if no safe interior boundary fits.
 * - On `threshold` / `manual` compaction:
 *   Preserves a recent tail of completed turns (up to `min(20_000, 20% of contextWindow)` tokens) when multiple
 *   turns exist in the active window and meaningful older history remains to compact; otherwise compacts through
 *   `lastSeq` (`firstKeptSeq = lastSeq + 1`).
 */
export function resolveSafeFirstKeptSeq(
  events: readonly SessionEvent[],
  input: Pick<RunCompactionInput, "trigger" | "activeTurnId" | "firstKeptSeq">,
  contextWindow?: number,
): { firstKeptSeq: number; eventsToSummarize: readonly SessionEvent[] } {
  const lastSeq = events.at(-1)?.seq ?? 0;
  if (input.firstKeptSeq !== undefined) {
    const firstKept = input.firstKeptSeq;
    return {
      firstKeptSeq: firstKept,
      eventsToSummarize: events.filter((e) => e.seq < firstKept),
    };
  }

  const windowFloor = activeWindowBoundarySeq(events);
  const activeEvents = projectActiveEvents(events).filter((e) => e.seq > windowFloor);
  const effectiveWindow = contextWindow ?? 128_000;
  const estimateSliceTokens = (slice: readonly SessionEvent[]): number =>
    historyMessages(slice).reduce((acc, m) => acc + estimateMessageTokens(m), 0);

  if (input.trigger === "overflow" && input.activeTurnId !== undefined) {
    const firstUserOfTurn = activeEvents.find((e) => e.type === "user.message" && e.turnId === input.activeTurnId);
    if (firstUserOfTurn !== undefined) {
      const priorEvents = events.filter((e) => e.seq < firstUserOfTurn.seq);
      const activeWindowPrior = activeEvents.filter((e) => e.seq < firstUserOfTurn.seq);
      const activeTurnEvents = activeEvents.filter((e) => e.seq >= firstUserOfTurn.seq);
      const activeTurnSteps = activeTurnEvents.filter((e) => e.type === "step.started");
      const activeTurnTokens = estimateSliceTokens(activeTurnEvents);
      // Keep the entire active turn when prior turns exist AND the active turn itself isn't the overflow cause.
      if (
        historyMessages(activeWindowPrior).length > 0 &&
        (activeTurnSteps.length <= 1 || activeTurnTokens < effectiveWindow * 0.65)
      ) {
        return { firstKeptSeq: firstUserOfTurn.seq, eventsToSummarize: priorEvents };
      }
      // Oversized single turn (or 2nd overflow after prior turns were already compacted):
      // Split at a safe interior `step.started` boundary (strictly after completed tool batches) when one fits!
      if (activeTurnSteps.length >= 2) {
        const keepBudget = Math.min(KEEP_RECENT_COMPACTION_TOKENS, Math.floor(effectiveWindow * 0.25));
        // Scan candidate boundaries from earliest interior step (index 1) toward the latest step.
        // Pick the earliest boundary whose kept tail fits within `keepBudget` while summarizing non-empty prefix.
        for (let i = 1; i < activeTurnSteps.length; i += 1) {
          const boundaryStep = activeTurnSteps[i];
          if (boundaryStep === undefined) continue;
          const prefix = events.filter((e) => e.seq < boundaryStep.seq);
          const kept = activeEvents.filter((e) => e.seq >= boundaryStep.seq);
          if (historyMessages(prefix).length === 0) continue;
          // Only keep interior tail if it actually contains meaningful remaining messages AND fits the keep budget.
          const keptMsgs = historyMessages(kept);
          const keptTokens = keptMsgs.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
          if (keptMsgs.length > 0 && keptTokens <= keepBudget) {
            return { firstKeptSeq: boundaryStep.seq, eventsToSummarize: prefix };
          }
        }
      }
      // If no interior tail fits safely within budget, compact the full overflowing turn so retry succeeds cleanly.
      return { firstKeptSeq: lastSeq + 1, eventsToSummarize: events };
    }
  }

  if (input.trigger === "threshold" || input.trigger === "manual") {
    const keepBudget = Math.min(KEEP_RECENT_COMPACTION_TOKENS, Math.floor(effectiveWindow * 0.2));
    // Collect safe turn-start boundaries (each `turn.started` after the first turn in the active window).
    const turnStarts = activeEvents.filter((e) => e.type === "turn.started");
    if (turnStarts.length >= 2 && keepBudget > 0) {
      let bestBoundary: number | undefined;
      for (let i = turnStarts.length - 1; i >= 1; i -= 1) {
        const candidate = turnStarts[i];
        if (candidate === undefined) continue;
        const prefix = events.filter((e) => e.seq < candidate.seq);
        const kept = activeEvents.filter((e) => e.seq >= candidate.seq);
        const prefixTokens = estimateSliceTokens(activeEvents.filter((e) => e.seq < candidate.seq));
        const keptTokens = estimateSliceTokens(kept);
        if (keptTokens > keepBudget) break;
        if (historyMessages(prefix).length > 0 && prefixTokens >= keptTokens) {
          bestBoundary = candidate.seq;
        }
      }
      if (bestBoundary !== undefined) {
        return {
          firstKeptSeq: bestBoundary,
          eventsToSummarize: events.filter((e) => e.seq < bestBoundary),
        };
      }
    }
  }

  return { firstKeptSeq: lastSeq + 1, eventsToSummarize: events };
}

/**
 * Executes a full context compaction for `sessionId`, writing immutable `compaction.requested` and
 * `compaction.completed` events and emitting `session/compactionUpdated`.
 */
export async function runSessionCompaction(
  deps: RunCompactionDeps,
  input: RunCompactionInput,
): Promise<CompactionEntry> {
  const { store, models, rpc, now } = deps;
  const summary = store.requireSummary(input.sessionId);
  const events = store.events(input.sessionId);
  const maxRewindSeqBefore = events.reduce(
    (max, evt) => (evt.type === "session.rewound" && evt.seq > max ? evt.seq : max),
    0,
  );
  const afterTurnId = findLastTurnId(events);

  const sessionModel = models.getModel(summary.modelId);
  const auxModel = input.compactionModelId !== null ? models.getModel(input.compactionModelId) : undefined;
  const targetModel = auxModel ?? sessionModel;
  if (targetModel === undefined) {
    throw new SokamiError(TurnErrorCode.modelUnavailable, "No available model for compaction", {
      details: { sessionId: input.sessionId },
    });
  }
  const provider = models.getProvider(targetModel.providerId);
  if (provider === undefined) {
    throw new SokamiError(TurnErrorCode.modelUnavailable, "Provider for compaction model no longer exists", {
      details: { sessionId: input.sessionId, modelId: targetModel.id },
    });
  }
  const { supported, defaultProtocol } = models.resolveProtocols(provider.protocol, targetModel);
  const useSessionModel = targetModel.id === summary.modelId;
  const protocol =
    useSessionModel && summary.protocol !== null && supported.includes(summary.protocol)
      ? summary.protocol
      : defaultProtocol;
  const effective = models.resolveEffectiveBaseUrl(provider, targetModel, protocol);

  // Fast-path commit when a valid warm background pre-compaction covers a balanced prefix in the active window.
  const pre = input.precomputed;
  const lastEventSeq = events.at(-1)?.seq ?? 0;
  const windowFloorSeq = activeWindowBoundarySeq(events);
  const usageAnchorFloor = latestUsageAnchorFloorSeq(events);
  const currentPromptUsed = summaryPrompt(deps.getCompactionPrompt(summary.projectId), targetModel.maxOutputTokens);
  const preKeptTailTokens =
    pre !== undefined && pre.upToSeq >= usageAnchorFloor && pre.upToSeq > windowFloorSeq && pre.upToSeq <= lastEventSeq
      ? historyMessages(events.filter((e) => e.seq > pre.upToSeq)).reduce((acc, m) => acc + estimateMessageTokens(m), 0)
      : Number.POSITIVE_INFINITY;
  const combinedTokensAfter = pre !== undefined ? pre.tokensAfter + preKeptTailTokens : Number.POSITIVE_INFINITY;
  if (
    pre !== undefined &&
    input.trigger === "threshold" &&
    (input.instructions === undefined || input.instructions.trim() === "") &&
    pre.summary.trim() !== "" &&
    pre.promptUsed === currentPromptUsed &&
    pre.modelId === targetModel.id &&
    pre.protocol === protocol &&
    pre.upToSeq > windowFloorSeq &&
    pre.upToSeq >= usageAnchorFloor &&
    pre.upToSeq <= lastEventSeq &&
    (input.firstKeptSeq === undefined || pre.upToSeq < input.firstKeptSeq) &&
    combinedTokensAfter < targetModel.contextWindow * 0.9
  ) {
    const preFirstKeptSeq = pre.upToSeq + 1;
    const commitTime = now();
    const itemId = newId("itm", commitTime);
    const afterFork = isAfterFork(events);
    const committed = store.write(input.sessionId, commitTime, (append) => {
      append({
        type: "compaction.requested",
        turnId: null,
        body: {
          itemId,
          mode: "prefix_replay",
          trigger: "threshold",
          modelId: targetModel.id,
          provider: {
            id: provider.id,
            name: provider.name,
            protocol: effective.protocol,
            baseUrl: effective.baseUrl,
          },
          model: {
            id: targetModel.id,
            modelId: targetModel.modelId,
            name: targetModel.name,
          },
          promptUsed: pre.promptUsed,
          firstKeptSeq: preFirstKeptSeq,
        },
      });
      return append({
        type: "compaction.completed",
        turnId: null,
        body: {
          itemId,
          summary: pre.summary,
          firstKeptSeq: preFirstKeptSeq,
          readFiles: [...pre.readFiles],
          modifiedFiles: [...pre.modifiedFiles],
          promptUsed: pre.promptUsed,
          status: "completed",
          tokensBefore: pre.tokensBefore,
          tokensAfter: combinedTokensAfter,
          ...(pre.usage === undefined ? {} : { usage: pre.usage }),
        },
      });
    });
    const finalEntry: CompactionEntry = {
      id: itemId,
      afterTurnId,
      ...(afterFork ? { afterFork: true as const } : {}),
      afterSeq: committed.result.seq,
      firstKeptSeq: preFirstKeptSeq,
      status: "completed",
      trigger: "threshold",
      mode: "prefix_replay",
      summary: pre.summary,
      readFiles: [...pre.readFiles],
      modifiedFiles: [...pre.modifiedFiles],
      tokensBefore: pre.tokensBefore,
      tokensAfter: combinedTokensAfter,
      createdAt: pre.createdAt,
      completedAt: commitTime,
    };
    notifyCompactionAndStats(rpc, store, input.sessionId, finalEntry, pre.usage !== undefined);
    return finalEntry;
  }

  const { firstKeptSeq, eventsToSummarize } = resolveSafeFirstKeptSeq(events, input, targetModel.contextWindow);
  const baseHydration = deps.resolveBlobPath === undefined ? undefined : { resolveBlobPath: deps.resolveBlobPath };
  const rawProjection = historyProjection(eventsToSummarize, undefined, baseHydration);
  const rawHistory = rawProjection.messages;
  if (rawHistory.length === 0) {
    throw new SokamiError(SessionErrorCode.compactionEmpty, "Nothing to compact in this session yet", {
      details: { sessionId: input.sessionId },
    });
  }

  const basePrompt = currentPromptUsed;
  const extra = input.instructions?.trim();
  const promptUsed =
    extra !== undefined && extra !== "" ? `${basePrompt}\n\nAdditional focus from user:\n${extra}` : basePrompt;

  const tracked = collectTrackedFiles(eventsToSummarize);
  const tokensBefore = rawHistory.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
  const locked = latestSystemSnapshot(events);
  const replaySystem = locked?.content ?? deps.getFallbackSystemPrompt(events);
  const replayTools = lastDeclaredTools(events) ?? deps.getTools();
  const fixedReplayTokens =
    estimateTextTokens(replaySystem) + (replayTools.length > 0 ? estimateTextTokens(JSON.stringify(replayTools)) : 0);
  const estimatedReplayTotal = tokensBefore + fixedReplayTokens + estimateTextTokens(promptUsed);

  // Force `serialized_transcript` on:
  // 1. Dedicated auxiliary compaction model (`!useSessionModel`)
  // 2. Emergency `overflow` (never replay the overflowing full history back to the same model!)
  // 3. Smaller context window or estimated replay input approaching window capacity (>= 85%)
  // 4. On a new turn, don't spend most of a tight window replaying tools and system text just to summarize history.
  const mustSerialize =
    !useSessionModel ||
    input.trigger === "overflow" ||
    (input.firstKeptSeq !== undefined && fixedReplayTokens > targetModel.contextWindow / 2) ||
    (sessionModel !== undefined && targetModel.contextWindow < sessionModel.contextWindow) ||
    estimatedReplayTotal >= targetModel.contextWindow * 0.85;
  const mode: CompactionMode = mustSerialize ? "serialized_transcript" : "prefix_replay";

  const startTime = now();
  const itemId = newId("itm", startTime);
  const reqWrite = store.write(input.sessionId, startTime, (append) =>
    append({
      type: "compaction.requested",
      turnId: null,
      body: {
        itemId,
        mode,
        trigger: input.trigger,
        ...(extra !== undefined && extra !== "" ? { instructions: extra } : {}),
        modelId: targetModel.id,
        provider: {
          id: provider.id,
          name: provider.name,
          protocol: effective.protocol,
          baseUrl: effective.baseUrl,
        },
        model: {
          id: targetModel.id,
          modelId: targetModel.modelId,
          name: targetModel.name,
        },
        promptUsed,
        firstKeptSeq,
      },
    }),
  );

  const afterFork = isAfterFork(events);

  const pendingEntry: CompactionEntry = {
    id: itemId,
    afterTurnId,
    ...(afterFork ? { afterFork: true as const } : {}),
    afterSeq: reqWrite.result.seq,
    firstKeptSeq,
    status: "running",
    trigger: input.trigger,
    mode,
    summary: "",
    readFiles: tracked.readFiles,
    modifiedFiles: tracked.modifiedFiles,
    tokensBefore,
    createdAt: startTime,
  };
  notifyCompactionAndStats(rpc, store, input.sessionId, pendingEntry, false);

  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener("abort", onParentAbort, { once: true });

  const fileListFooter = [formatFileListFooter(tracked), formatActiveTodosFooter(foldSessionTodos(eventsToSummarize))]
    .filter(Boolean)
    .join("\n\n");

  const effectiveReasoning = resolveCompactionReasoning(
    input.compactionReasoning,
    summary.reasoning,
    targetModel.reasoningLevels,
    mode === "prefix_replay",
  );
  const effectiveCacheKey =
    mode === "prefix_replay" ? (input.cacheKey ?? resolveSessionCacheKey(input.sessionId, store)) : undefined;

  let output: AssistantOutput | undefined;
  let totalUsage: ModelUsage | undefined;
  let caughtError: string | undefined;
  try {
    controller.signal.throwIfAborted();
    if (mode === "prefix_replay") {
      // Reuse locked system prompt + exact last declared tools + incremental tool timeline + hydrated images so Prompt Cache hits!
      const projected =
        (await hydrateReplayProjection(
          deps,
          eventsToSummarize,
          windowFloorSeq,
          targetModel.input.includes("image"),
          rawProjection,
          controller.signal,
        )) ?? rawProjection;
      const requestToolTimeline = projected.toolTimeline;
      const requestTools = replayTools.length > 0 ? [...replayTools] : undefined;
      const replayPromptParts = [
        promptUsed,
        ...(requestTools !== undefined ? [NO_TOOLS_COMPACTION_NOTICE] : []),
        ...(fileListFooter !== "" ? [fileListFooter] : []),
      ];

      ({ output, totalUsage } = await streamCompactionSummary(
        models,
        {
          modelId: targetModel.id,
          maxOutputTokens: targetModel.maxOutputTokens,
          protocol,
          system: replaySystem,
          ...(locked?.parts !== undefined ? { systemParts: locked.parts } : {}),
          messages: [...projected.messages, { role: "user", text: replayPromptParts.join("\n\n") }],
          ...(requestTools === undefined ? {} : { tools: requestTools }),
          ...(requestToolTimeline === undefined ? {} : { toolTimeline: requestToolTimeline }),
          ...(effectiveCacheKey === undefined ? {} : { cacheKey: effectiveCacheKey }),
          reasoning: effectiveReasoning,
          allowNoToolFallback: true,
        },
        controller.signal,
      ));
    } else {
      const maxOutputTokens = Math.min(4096, targetModel.maxOutputTokens);
      const window = targetModel.contextWindow;
      const available =
        window - maxOutputTokens - estimateTextTokens(promptUsed) - estimateTextTokens(fileListFooter) - 160;
      const limit = Math.min(
        Math.floor(window * 0.6),
        available - Math.min(maxOutputTokens, Math.floor(available / 2)),
      );
      let previous = "";
      for (const transcript of transcriptBatches(rawHistory, limit)) {
        controller.signal.throwIfAborted();
        const text = [
          previous &&
            "Update this running summary with the next transcript segment. Retain all active constraints and corrections:",
          previous,
          "Conversation transcript to summarize:",
          transcript,
          fileListFooter,
        ]
          .filter(Boolean)
          .join("\n\n");
        if (estimateTextTokens(text) + estimateTextTokens(promptUsed) + maxOutputTokens + 64 > window) {
          throw new Error("Compaction summary and transcript exceed the model context window");
        }
        const step = await streamCompactionSummary(
          models,
          {
            modelId: targetModel.id,
            maxOutputTokens,
            protocol,
            system: promptUsed,
            messages: [{ role: "user", text }],
            reasoning: effectiveReasoning,
            allowNoToolFallback: false,
          },
          controller.signal,
        );
        output = step.output;
        totalUsage = mergeCompactionUsage(totalUsage, step.totalUsage);
        previous = extractSummaryText(output);
        if (!previous) break;
      }
    }
  } catch (error) {
    caughtError = error instanceof Error ? error.message : String(error);
  } finally {
    input.signal?.removeEventListener("abort", onParentAbort);
  }

  const endTime = now();
  const latestSummary = store.summary(input.sessionId);
  if (latestSummary === undefined) {
    return {
      id: itemId,
      afterTurnId,
      ...(afterFork ? { afterFork: true as const } : {}),
      afterSeq: reqWrite.result.seq,
      firstKeptSeq,
      status: "interrupted",
      trigger: input.trigger,
      mode,
      summary: "",
      readFiles: tracked.readFiles,
      modifiedFiles: tracked.modifiedFiles,
      tokensBefore,
      createdAt: startTime,
      completedAt: endTime,
    };
  }
  const latestEvents = store.events(input.sessionId);
  const maxRewindSeqAfter = latestEvents.reduce(
    (max, evt) => (evt.type === "session.rewound" && evt.seq > max ? evt.seq : max),
    0,
  );
  if (maxRewindSeqAfter > maxRewindSeqBefore) {
    const requestStillActive = projectActiveEvents(latestEvents).some(
      (evt) => evt.type === "compaction.requested" && evt.body.itemId === itemId,
    );
    let afterSeq = reqWrite.result.seq;
    if (requestStillActive) {
      const doneWrite = store.write(input.sessionId, endTime, (append) =>
        append({
          type: "compaction.completed",
          turnId: null,
          body: {
            itemId,
            summary: "",
            firstKeptSeq,
            readFiles: tracked.readFiles,
            modifiedFiles: tracked.modifiedFiles,
            promptUsed,
            status: "interrupted",
            tokensBefore,
            ...(totalUsage === undefined ? {} : { usage: totalUsage }),
          },
        }),
      );
      afterSeq = doneWrite.result.seq;
    }
    const supersededEntry: CompactionEntry = {
      id: itemId,
      afterTurnId,
      ...(afterFork ? { afterFork: true as const } : {}),
      afterSeq,
      firstKeptSeq,
      status: "interrupted",
      trigger: input.trigger,
      mode,
      summary: "",
      readFiles: tracked.readFiles,
      modifiedFiles: tracked.modifiedFiles,
      tokensBefore,
      createdAt: startTime,
      completedAt: endTime,
    };
    if (requestStillActive) {
      notifyCompactionAndStats(rpc, store, input.sessionId, supersededEntry, totalUsage !== undefined);
    }
    return supersededEntry;
  }

  const summaryText = caughtError === undefined && !controller.signal.aborted ? extractSummaryText(output) : "";

  const status: "completed" | "failed" | "interrupted" =
    input.signal?.aborted || output?.outcome === "interrupted"
      ? "interrupted"
      : summaryText !== ""
        ? "completed"
        : "failed";
  const errorMsg =
    status === "failed"
      ? (caughtError ??
        output?.error?.message ??
        (output === undefined
          ? "Compaction ended without a final response"
          : output.outcome === "truncated"
            ? "Compaction summary was truncated"
            : output.blocks.some((block) => block.type === "toolCall")
              ? "Compaction returned a tool call"
              : "Compaction model returned an empty summary"))
      : undefined;
  const tokensAfter = status === "completed" ? estimateTextTokens(summaryText) : undefined;

  const doneWrite = store.write(input.sessionId, endTime, (append) =>
    append({
      type: "compaction.completed",
      turnId: null,
      body: {
        itemId,
        summary: summaryText,
        firstKeptSeq,
        readFiles: tracked.readFiles,
        modifiedFiles: tracked.modifiedFiles,
        promptUsed,
        status,
        ...(errorMsg === undefined ? {} : { error: errorMsg }),
        tokensBefore,
        ...(tokensAfter === undefined ? {} : { tokensAfter }),
        ...(totalUsage === undefined ? {} : { usage: totalUsage }),
      },
    }),
  );

  const finalEntry: CompactionEntry = {
    id: itemId,
    afterTurnId,
    ...(afterFork ? { afterFork: true as const } : {}),
    afterSeq: doneWrite.result.seq,
    firstKeptSeq,
    status,
    trigger: input.trigger,
    mode,
    summary: summaryText,
    readFiles: tracked.readFiles,
    modifiedFiles: tracked.modifiedFiles,
    tokensBefore,
    ...(tokensAfter === undefined ? {} : { tokensAfter }),
    ...(errorMsg === undefined ? {} : { error: errorMsg }),
    createdAt: startTime,
    completedAt: endTime,
  };

  notifyCompactionAndStats(rpc, store, input.sessionId, finalEntry, totalUsage !== undefined);

  return finalEntry;
}

/**
 * Speculatively generates a same-model `prefix_replay` compaction summary up to a balanced `upToSeq`
 * without mutating the session event log, so hitting the threshold commits immediately while KV cache was still warm.
 */
export async function precomputeWarmCompaction(
  deps: Omit<RunCompactionDeps, "rpc">,
  input: {
    sessionId: SessionId;
    upToSeq: number;
    recordUsage?: (usage: ModelUsage) => void;
    compactionReasoning?: ReasoningLevel | null;
    cacheKey?: string;
    signal?: AbortSignal;
  },
): Promise<PrecomputedCompaction | null> {
  const { store, models, now } = deps;
  const summary = store.summary(input.sessionId);
  if (summary === undefined) return null;
  const targetModel = models.getModel(summary.modelId);
  if (targetModel === undefined) return null;
  const provider = models.getProvider(targetModel.providerId);
  if (provider === undefined) return null;

  const { supported, defaultProtocol } = models.resolveProtocols(provider.protocol, targetModel);
  const protocol =
    summary.protocol !== null && supported.includes(summary.protocol) ? summary.protocol : defaultProtocol;
  const events = store.events(input.sessionId);
  const windowFloorSeq = activeWindowBoundarySeq(events);
  if (input.upToSeq <= windowFloorSeq) return null;

  const eventsToSummarize = projectActiveEvents(events).filter((e) => e.seq <= input.upToSeq);
  const baseHydration = deps.resolveBlobPath === undefined ? undefined : { resolveBlobPath: deps.resolveBlobPath };
  let projected = historyProjection(eventsToSummarize, undefined, baseHydration);
  if (projected.messages.length === 0) return null;

  const promptUsed = summaryPrompt(deps.getCompactionPrompt(summary.projectId), targetModel.maxOutputTokens);
  const tracked = collectTrackedFiles(eventsToSummarize);
  const tokensBefore = projected.messages.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
  const locked = latestSystemSnapshot(eventsToSummarize);
  const replaySystem = locked?.content ?? deps.getFallbackSystemPrompt(eventsToSummarize);
  const replayTools = lastDeclaredTools(eventsToSummarize) ?? deps.getTools();
  const estimatedReplayTotal =
    tokensBefore +
    estimateTextTokens(replaySystem) +
    estimateTextTokens(promptUsed) +
    (replayTools.length > 0 ? estimateTextTokens(JSON.stringify(replayTools)) : 0);
  if (estimatedReplayTotal >= targetModel.contextWindow * 0.85) return null;

  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort();
  if (input.signal?.aborted) return null;
  input.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const hydrated = await hydrateReplayProjection(
      deps,
      eventsToSummarize,
      windowFloorSeq,
      targetModel.input.includes("image"),
      projected,
      controller.signal,
    );
    if (hydrated === null) return null;
    projected = hydrated;

    const fileListFooter = [formatFileListFooter(tracked), formatActiveTodosFooter(foldSessionTodos(eventsToSummarize))]
      .filter(Boolean)
      .join("\n\n");
    const requestTools = replayTools.length > 0 ? [...replayTools] : undefined;
    const replayPromptParts = [
      promptUsed,
      ...(requestTools !== undefined ? [NO_TOOLS_COMPACTION_NOTICE] : []),
      ...(fileListFooter !== "" ? [fileListFooter] : []),
    ];
    const requestMessages: ModelMessage[] = [
      ...projected.messages,
      { role: "user", text: replayPromptParts.join("\n\n") },
    ];

    const effectiveReasoning = resolveCompactionReasoning(
      input.compactionReasoning,
      summary.reasoning,
      targetModel.reasoningLevels,
      true,
    );
    const effectiveCacheKey = input.cacheKey ?? resolveSessionCacheKey(input.sessionId, store);

    const createdAt = now();
    const { output, totalUsage } = await streamCompactionSummary(
      models,
      {
        modelId: targetModel.id,
        maxOutputTokens: targetModel.maxOutputTokens,
        protocol,
        system: replaySystem,
        ...(locked?.parts !== undefined ? { systemParts: locked.parts } : {}),
        messages: requestMessages,
        ...(requestTools === undefined ? {} : { tools: requestTools }),
        ...(projected.toolTimeline === undefined ? {} : { toolTimeline: projected.toolTimeline }),
        cacheKey: effectiveCacheKey,
        reasoning: effectiveReasoning,
        allowNoToolFallback: true,
      },
      controller.signal,
    );
    // Record the cost even when the speculative summary is invalidated, expired or never used.
    if (totalUsage) input.recordUsage?.(totalUsage);
    if (controller.signal.aborted) return null;
    const summaryText = extractSummaryText(output);
    if (summaryText === "") return null;
    return {
      upToSeq: input.upToSeq,
      summary: summaryText,
      readFiles: tracked.readFiles,
      modifiedFiles: tracked.modifiedFiles,
      promptUsed,
      tokensBefore,
      tokensAfter: estimateTextTokens(summaryText),
      ...(totalUsage === undefined || input.recordUsage ? {} : { usage: totalUsage }),
      modelId: targetModel.id,
      protocol,
      createdAt,
    };
  } catch {
    return null;
  } finally {
    input.signal?.removeEventListener("abort", onParentAbort);
  }
}
