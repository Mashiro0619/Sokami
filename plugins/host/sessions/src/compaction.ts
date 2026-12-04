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
} from "./context-inspector.ts";
import type { SessionEvent } from "./events.ts";
import {
  type CompactionEntry,
  type CompactionMode,
  type CompactionTrigger,
  SessionErrorCode,
  TurnErrorCode,
} from "./protocol.ts";
import { foldSessionStats, hasSessionStatsActivity } from "./stats.ts";
import type { SessionStore } from "./store.ts";

const DEFAULT_FALLBACK_COMPACTION_PROMPT = [
  "Summarize the conversation so far into a concise engineering checkpoint with sections:",
  "## Goal & Requirements",
  "## Progress & Completed Work",
  "## Key Technical Context",
  "## Pending Next Steps",
  "Preserve exact file paths, symbol names, commands, and verified results verbatim.",
].join("\n");

/** Trims text from the end to fit within `maxTokens` using CJK-aware `estimateTextTokens`. */
function trimPrefixToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text === "") return "";
  if (estimateTextTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTextTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

/** Trims text from the start (keeping newest suffix) to fit within `maxTokens` using CJK-aware `estimateTextTokens`. */
function trimSuffixToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text === "") return "";
  if (estimateTextTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTextTokens(text.slice(text.length - mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(text.length - lo);
}

/** Serializes model messages into a token-bounded plain-text transcript (safe for CJK + auxiliary/overflow models). */
export function serializeMessagesForTranscript(messages: readonly ModelMessage[], maxTokens: number): string {
  const chunks: string[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      const imgNote = msg.images !== undefined && msg.images.length > 0 ? `\n[${msg.images.length} image(s)]` : "";
      chunks.push(`### USER\n${msg.text.slice(0, 6000)}${imgNote}`);
    } else if (msg.role === "assistant") {
      const parts: string[] = [];
      for (const b of msg.output.blocks) {
        if (b.type === "text" && b.text.trim() !== "") parts.push(b.text.slice(0, 4000));
        else if (b.type === "toolCall") {
          parts.push(`[call ${b.name}(${JSON.stringify(b.arguments).slice(0, 500)})]`);
        }
      }
      if (parts.length > 0) chunks.push(`### ASSISTANT\n${parts.join("\n")}`);
    } else if (msg.role === "toolResult") {
      const text = msg.content
        .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
        .map((p) => p.text)
        .join("\n");
      const snippet = text.length > 1200 ? `${text.slice(0, 800)}\n... [truncated] ...\n${text.slice(-300)}` : text;
      chunks.push(`### TOOL RESULT (${msg.toolName}${msg.isError ? " ERROR" : ""})\n${snippet}`);
    }
  }

  let joined = chunks.join("\n\n");
  if (estimateTextTokens(joined) > maxTokens) {
    const headTokens = Math.max(200, Math.floor(maxTokens * 0.25));
    const tailTokens = Math.max(400, maxTokens - headTokens - 32);
    joined = `${trimPrefixToTokens(joined, headTokens)}\n\n... [middle transcript omitted for budget] ...\n\n${trimSuffixToTokens(joined, tailTokens)}`;
  }
  return joined;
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

const NO_TOOLS_COMPACTION_NOTICE =
  "Important: Do NOT invoke any tools. Reply directly with the Markdown checkpoint summary text only.";

function extractSummaryText(output: AssistantOutput | undefined): string {
  if (output === undefined || (output.outcome !== "completed" && output.outcome !== "truncated")) return "";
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

/**
 * Picks a safe `firstKeptSeq` boundary:
 * - On `overflow` during an active turn, keeps the active turn's `user.message` (when earlier history exists to
 *   summarize) so retrying the step still sees the user's current question!
 * - Otherwise summarizes through `lastSeq` (`firstKeptSeq = lastSeq + 1`).
 */
function resolveSafeFirstKeptSeq(
  events: readonly SessionEvent[],
  input: RunCompactionInput,
): { firstKeptSeq: number; eventsToSummarize: readonly SessionEvent[] } {
  const lastSeq = events.at(-1)?.seq ?? 0;
  if (input.firstKeptSeq !== undefined) {
    const firstKept = input.firstKeptSeq;
    return {
      firstKeptSeq: firstKept,
      eventsToSummarize: events.filter((e) => e.seq < firstKept),
    };
  }
  if (input.trigger === "overflow" && input.activeTurnId !== undefined) {
    const firstUserOfTurn = events.find((e) => e.type === "user.message" && e.turnId === input.activeTurnId);
    if (firstUserOfTurn !== undefined) {
      const priorEvents = events.filter((e) => e.seq < firstUserOfTurn.seq);
      // Only keep the active turn's user message when there IS prior history before it to compact!
      if (historyMessages(priorEvents).length > 0) {
        return { firstKeptSeq: firstUserOfTurn.seq, eventsToSummarize: priorEvents };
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
  if (
    pre !== undefined &&
    input.trigger === "threshold" &&
    (input.instructions === undefined || input.instructions.trim() === "") &&
    pre.summary.trim() !== "" &&
    pre.modelId === targetModel.id &&
    pre.protocol === protocol &&
    pre.upToSeq > windowFloorSeq &&
    pre.upToSeq <= lastEventSeq
  ) {
    const preFirstKeptSeq = pre.upToSeq + 1;
    const commitTime = now();
    const itemId = newId("itm", commitTime);
    let lastForkSeq = 0;
    let lastTurnStartedSeq = 0;
    for (const evt of events) {
      if (evt.type === "session.forked") lastForkSeq = evt.seq;
      else if (evt.type === "turn.started") lastTurnStartedSeq = evt.seq;
    }
    const afterFork = lastForkSeq > 0 && lastTurnStartedSeq < lastForkSeq;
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
          tokensAfter: pre.tokensAfter,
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
      tokensAfter: pre.tokensAfter,
      createdAt: pre.createdAt,
      completedAt: commitTime,
    };
    rpc.notifyTopic(`session:${input.sessionId}`, "session/compactionUpdated", {
      sessionId: input.sessionId,
      compaction: finalEntry,
    });
    if (pre.usage !== undefined) {
      const stats = foldSessionStats(store.events(input.sessionId));
      if (hasSessionStatsActivity(stats)) {
        rpc.notifyTopic(`session:${input.sessionId}`, "session/statsUpdated", { sessionId: input.sessionId, stats });
      }
    }
    return finalEntry;
  }

  const { firstKeptSeq, eventsToSummarize } = resolveSafeFirstKeptSeq(events, input);
  const baseHydration = deps.resolveBlobPath === undefined ? undefined : { resolveBlobPath: deps.resolveBlobPath };
  const rawProjection = historyProjection(eventsToSummarize, undefined, baseHydration);
  const rawHistory = rawProjection.messages;
  if (rawHistory.length === 0) {
    throw new SokamiError(SessionErrorCode.compactionEmpty, "Nothing to compact in this session yet", {
      details: { sessionId: input.sessionId },
    });
  }

  const basePrompt = deps.getCompactionPrompt(summary.projectId).trim() || DEFAULT_FALLBACK_COMPACTION_PROMPT;
  const extra = input.instructions?.trim();
  const promptUsed =
    extra !== undefined && extra !== "" ? `${basePrompt}\n\nAdditional focus from user:\n${extra}` : basePrompt;

  const tracked = collectTrackedFiles(eventsToSummarize);
  const tokensBefore = rawHistory.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
  const locked = latestSystemSnapshot(events);
  const replaySystem = locked?.content ?? deps.getFallbackSystemPrompt(events);
  const replayTools = lastDeclaredTools(events) ?? deps.getTools();
  const estimatedReplayTotal =
    tokensBefore +
    estimateTextTokens(replaySystem) +
    estimateTextTokens(promptUsed) +
    (replayTools.length > 0 ? estimateTextTokens(JSON.stringify(replayTools)) : 0);

  // Force `serialized_transcript` on:
  // 1. Dedicated auxiliary compaction model (`!useSessionModel`)
  // 2. Emergency `overflow` (never replay the overflowing full history back to the same model!)
  // 3. Smaller context window or estimated replay input approaching window capacity (>= 85%)
  const mustSerialize =
    !useSessionModel ||
    input.trigger === "overflow" ||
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

  let lastForkSeq = 0;
  let lastTurnStartedSeq = 0;
  for (const evt of events) {
    if (evt.type === "session.forked") lastForkSeq = evt.seq;
    else if (evt.type === "turn.started") lastTurnStartedSeq = evt.seq;
  }
  const afterFork = lastForkSeq > 0 && lastTurnStartedSeq < lastForkSeq;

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
  rpc.notifyTopic(`session:${input.sessionId}`, "session/compactionUpdated", {
    sessionId: input.sessionId,
    compaction: pendingEntry,
  });

  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort();
  input.signal?.addEventListener("abort", onParentAbort, { once: true });

  const fileListFooter = [
    tracked.readFiles.length > 0 ? `Files read so far:\n${tracked.readFiles.map((f) => `- ${f}`).join("\n")}` : "",
    tracked.modifiedFiles.length > 0
      ? `Files modified so far:\n${tracked.modifiedFiles.map((f) => `- ${f}`).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  let requestSystem: string;
  let requestMessages: ModelMessage[];
  let requestTools: ModelToolDefinition[] | undefined;
  let requestToolTimeline: ModelToolTimelineEntry[] | undefined;

  if (mode === "prefix_replay") {
    // Reuse locked system prompt + exact last declared tools + incremental tool timeline + hydrated images so Prompt Cache hits!
    let replayHistory = rawHistory;
    requestToolTimeline = rawProjection.toolTimeline;
    if (deps.hydrateImages !== undefined && targetModel.input.includes("image")) {
      const imageIds = new Set<ResourceId>();
      for (const evt of eventsToSummarize) {
        if (evt.type === "user.message" && evt.body.attachments !== undefined) {
          for (const att of evt.body.attachments) {
            if (att.kind === "image") imageIds.add(att.resourceId);
          }
        }
      }
      if (imageIds.size > 0) {
        const imageParts = await deps.hydrateImages([...imageIds], controller.signal);
        const hydrated = historyProjection(eventsToSummarize, undefined, {
          ...(imageParts.size > 0 ? { imageParts } : {}),
          ...(deps.resolveBlobPath === undefined ? {} : { resolveBlobPath: deps.resolveBlobPath }),
        });
        replayHistory = hydrated.messages;
        requestToolTimeline = hydrated.toolTimeline;
      }
    }
    requestSystem = replaySystem;
    if (replayTools.length > 0) requestTools = [...replayTools];
    const replayPromptParts = [promptUsed];
    if (requestTools !== undefined) replayPromptParts.push(NO_TOOLS_COMPACTION_NOTICE);
    if (fileListFooter !== "") replayPromptParts.push(fileListFooter);
    requestMessages = [
      ...replayHistory,
      {
        role: "user",
        text: replayPromptParts.join("\n\n"),
      },
    ];
  } else {
    // Token-bounded transcript (60% of target window, CJK-safe via `estimateTextTokens`) with zero tools!
    const maxTranscriptTokens = Math.max(2_000, Math.floor(targetModel.contextWindow * 0.6));
    const transcript = serializeMessagesForTranscript(rawHistory, maxTranscriptTokens);
    requestSystem = promptUsed;
    requestMessages = [
      {
        role: "user",
        text: ["Conversation transcript to summarize:", transcript, fileListFooter].filter(Boolean).join("\n\n"),
      },
    ];
  }

  const explicitReasoning = input.compactionReasoning ?? null;
  const effectiveReasoning: ReasoningLevel =
    explicitReasoning !== null
      ? explicitReasoning === "off" || targetModel.reasoningLevels.length === 0
        ? "off"
        : targetModel.reasoningLevels.includes(explicitReasoning)
          ? explicitReasoning
          : (targetModel.reasoningLevels[0] ?? "off")
      : mode === "prefix_replay" &&
          (summary.reasoning === "off" || targetModel.reasoningLevels.includes(summary.reasoning))
        ? summary.reasoning
        : "off";

  const effectiveCacheKey =
    mode === "prefix_replay" ? (input.cacheKey ?? resolveSessionCacheKey(input.sessionId, store)) : undefined;

  const invokeCompaction = async (forceNoTools: boolean): Promise<AssistantOutput | undefined> => {
    let result: AssistantOutput | undefined;
    const stream = models.stream(
      {
        modelId: targetModel.id,
        protocol,
        system: requestSystem,
        ...(mode === "prefix_replay" && locked?.parts !== undefined && locked.parts.length >= 2
          ? { systemParts: [...locked.parts] }
          : {}),
        messages: requestMessages,
        // Keep `toolChoice` omitted on attempt 1 so Anthropic's `messages` prompt cache stays warm;
        // fall back to `toolChoice: "none"` only if the model unexpectedly responds solely with tool calls.
        ...(requestTools !== undefined
          ? forceNoTools
            ? { tools: requestTools, toolChoice: "none" as const }
            : { tools: requestTools }
          : {}),
        ...(requestToolTimeline !== undefined && requestToolTimeline.length >= 2
          ? { toolTimeline: requestToolTimeline }
          : {}),
        ...(effectiveCacheKey !== undefined && effectiveCacheKey !== "" ? { cacheKey: effectiveCacheKey } : {}),
        reasoning: effectiveReasoning,
        maxOutputTokens: Math.min(4096, targetModel.maxOutputTokens),
      },
      controller.signal,
    );
    for await (const event of stream) {
      if (event.type === "end") {
        result = event.output;
        break;
      }
    }
    return result;
  };

  let output: AssistantOutput | undefined;
  let totalUsage: ModelUsage | undefined;
  let caughtError: string | undefined;
  try {
    output = await invokeCompaction(false);
    totalUsage = output?.usage;
    const needsNoToolFallback =
      mode === "prefix_replay" &&
      requestTools !== undefined &&
      !controller.signal.aborted &&
      extractSummaryText(output) === "" &&
      output !== undefined &&
      (output.outcome === "completed" || output.outcome === "truncated") &&
      output.blocks.some((b) => b.type === "toolCall");
    if (needsNoToolFallback) {
      const retryOutput = await invokeCompaction(true);
      totalUsage = mergeCompactionUsage(totalUsage, retryOutput?.usage);
      if (retryOutput !== undefined) output = retryOutput;
    }
  } catch (error) {
    caughtError = error instanceof Error ? error.message : String(error);
  } finally {
    input.signal?.removeEventListener("abort", onParentAbort);
  }

  const endTime = now();
  const summaryText = extractSummaryText(output);

  const status: "completed" | "failed" | "interrupted" =
    input.signal?.aborted || output?.outcome === "interrupted"
      ? "interrupted"
      : summaryText !== ""
        ? "completed"
        : "failed";
  const errorMsg =
    status === "failed"
      ? (caughtError ?? output?.error?.message ?? "Compaction model returned an empty summary")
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

  rpc.notifyTopic(`session:${input.sessionId}`, "session/compactionUpdated", {
    sessionId: input.sessionId,
    compaction: finalEntry,
  });
  if (totalUsage !== undefined) {
    const stats = foldSessionStats(store.events(input.sessionId));
    if (hasSessionStatsActivity(stats)) {
      rpc.notifyTopic(`session:${input.sessionId}`, "session/statsUpdated", { sessionId: input.sessionId, stats });
    }
  }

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
  if (input.upToSeq <= activeWindowBoundarySeq(events)) return null;

  const eventsToSummarize = events.filter((e) => e.seq <= input.upToSeq);
  const baseHydration = deps.resolveBlobPath === undefined ? undefined : { resolveBlobPath: deps.resolveBlobPath };
  let projected = historyProjection(eventsToSummarize, undefined, baseHydration);
  if (projected.messages.length === 0) return null;

  const promptUsed = deps.getCompactionPrompt(summary.projectId).trim() || DEFAULT_FALLBACK_COMPACTION_PROMPT;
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
    if (deps.hydrateImages !== undefined && targetModel.input.includes("image")) {
      const imageIds = new Set<ResourceId>();
      for (const evt of eventsToSummarize) {
        if (evt.type === "user.message" && evt.body.attachments !== undefined) {
          for (const att of evt.body.attachments) {
            if (att.kind === "image") imageIds.add(att.resourceId);
          }
        }
      }
      if (imageIds.size > 0) {
        const imageParts = await deps.hydrateImages([...imageIds], controller.signal);
        if (controller.signal.aborted) return null;
        projected = historyProjection(eventsToSummarize, undefined, {
          ...(imageParts.size > 0 ? { imageParts } : {}),
          ...(deps.resolveBlobPath === undefined ? {} : { resolveBlobPath: deps.resolveBlobPath }),
        });
      }
    }

    const fileListFooter = [
      tracked.readFiles.length > 0 ? `Files read so far:\n${tracked.readFiles.map((f) => `- ${f}`).join("\n")}` : "",
      tracked.modifiedFiles.length > 0
        ? `Files modified so far:\n${tracked.modifiedFiles.map((f) => `- ${f}`).join("\n")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const requestTools = replayTools.length > 0 ? [...replayTools] : undefined;
    const replayPromptParts = [promptUsed];
    if (requestTools !== undefined) replayPromptParts.push(NO_TOOLS_COMPACTION_NOTICE);
    if (fileListFooter !== "") replayPromptParts.push(fileListFooter);
    const requestMessages: ModelMessage[] = [
      ...projected.messages,
      { role: "user", text: replayPromptParts.join("\n\n") },
    ];

    const explicitReasoning = input.compactionReasoning ?? null;
    const effectiveReasoning: ReasoningLevel =
      explicitReasoning !== null
        ? explicitReasoning === "off" || targetModel.reasoningLevels.length === 0
          ? "off"
          : targetModel.reasoningLevels.includes(explicitReasoning)
            ? explicitReasoning
            : (targetModel.reasoningLevels[0] ?? "off")
        : summary.reasoning === "off" || targetModel.reasoningLevels.includes(summary.reasoning)
          ? summary.reasoning
          : "off";
    const effectiveCacheKey = input.cacheKey ?? resolveSessionCacheKey(input.sessionId, store);

    const invoke = async (forceNoTools: boolean): Promise<AssistantOutput | undefined> => {
      let result: AssistantOutput | undefined;
      const stream = models.stream(
        {
          modelId: targetModel.id,
          protocol,
          system: replaySystem,
          ...(locked?.parts !== undefined && locked.parts.length >= 2 ? { systemParts: [...locked.parts] } : {}),
          messages: requestMessages,
          ...(requestTools !== undefined
            ? forceNoTools
              ? { tools: requestTools, toolChoice: "none" as const }
              : { tools: requestTools }
            : {}),
          ...(projected.toolTimeline !== undefined && projected.toolTimeline.length >= 2
            ? { toolTimeline: projected.toolTimeline }
            : {}),
          ...(effectiveCacheKey !== "" ? { cacheKey: effectiveCacheKey } : {}),
          reasoning: effectiveReasoning,
          maxOutputTokens: Math.min(4096, targetModel.maxOutputTokens),
        },
        controller.signal,
      );
      for await (const event of stream) {
        if (event.type === "end") {
          result = event.output;
          break;
        }
      }
      return result;
    };

    const createdAt = now();
    let output = await invoke(false);
    let totalUsage = output?.usage;
    const needsFallback =
      requestTools !== undefined &&
      !controller.signal.aborted &&
      extractSummaryText(output) === "" &&
      output !== undefined &&
      (output.outcome === "completed" || output.outcome === "truncated") &&
      output.blocks.some((b) => b.type === "toolCall");
    if (needsFallback) {
      const retryOutput = await invoke(true);
      totalUsage = mergeCompactionUsage(totalUsage, retryOutput?.usage);
      if (retryOutput !== undefined) output = retryOutput;
    }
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
      ...(totalUsage === undefined ? {} : { usage: totalUsage }),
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
