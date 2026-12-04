// Auto & Manual Context Compaction:
// - Dual summary mode:
//   1. `prefix_replay` when compacting with the session's own model and safely below window capacity
//      (reuses Prompt Cache with matching system prompt, last declared tools, hydrated images, and `toolChoice: "none"`).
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
  ModelToolDefinition,
  ReasoningLevel,
} from "@sokami/host-models/protocol";
import type { RpcService } from "@sokami/host-rpc";
import { historyMessages, lastDeclaredTools, latestSystemSnapshot } from "./build-request.ts";
import { collectTrackedFiles, estimateMessageTokens, estimateTextTokens } from "./context-inspector.ts";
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

export interface RunCompactionInput {
  sessionId: SessionId;
  trigger: CompactionTrigger;
  instructions?: string;
  compactionModelId: ModelId | null;
  /** Optional explicit reasoning override (`null` / omitted = `summary.reasoning` on `prefix_replay`, `"off"` otherwise). */
  compactionReasoning?: ReasoningLevel | null;
  signal?: AbortSignal;
  /** Current running turn ID when auto-compacting mid-turn (used to preserve the active user question on overflow). */
  activeTurnId?: TurnId;
  /** Optional `firstKeptSeq` override. */
  firstKeptSeq?: number;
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

  const { firstKeptSeq, eventsToSummarize } = resolveSafeFirstKeptSeq(events, input);
  const baseHydration = deps.resolveBlobPath === undefined ? undefined : { resolveBlobPath: deps.resolveBlobPath };
  const rawHistory = historyMessages(eventsToSummarize, undefined, baseHydration);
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

  if (mode === "prefix_replay") {
    // Reuse locked system prompt + exact last declared tools + hydrated images so Prompt Cache hits!
    let replayHistory = rawHistory;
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
        replayHistory = historyMessages(eventsToSummarize, undefined, {
          ...(imageParts.size > 0 ? { imageParts } : {}),
          ...(deps.resolveBlobPath === undefined ? {} : { resolveBlobPath: deps.resolveBlobPath }),
        });
      }
    }
    requestSystem = replaySystem;
    if (replayTools.length > 0) requestTools = [...replayTools];
    requestMessages = [
      ...replayHistory,
      {
        role: "user",
        text: fileListFooter === "" ? promptUsed : `${promptUsed}\n\n${fileListFooter}`,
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

  let output: AssistantOutput | undefined;
  let caughtError: string | undefined;
  try {
    const stream = models.stream(
      {
        modelId: targetModel.id,
        protocol,
        system: requestSystem,
        messages: requestMessages,
        // Always set `toolChoice: "none"` whenever tools are attached to prefix_replay so the model outputs summary text!
        ...(requestTools !== undefined ? { tools: requestTools, toolChoice: "none" as const } : {}),
        reasoning: effectiveReasoning,
        maxOutputTokens: Math.min(4096, targetModel.maxOutputTokens),
      },
      controller.signal,
    );
    for await (const event of stream) {
      if (event.type === "end") {
        output = event.output;
        break;
      }
    }
  } catch (error) {
    caughtError = error instanceof Error ? error.message : String(error);
  } finally {
    input.signal?.removeEventListener("abort", onParentAbort);
  }

  const endTime = now();
  const summaryText =
    output !== undefined && (output.outcome === "completed" || output.outcome === "truncated")
      ? output.blocks
          .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim()
      : "";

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
        ...(output?.usage === undefined ? {} : { usage: output.usage }),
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
  if (output?.usage !== undefined) {
    const stats = foldSessionStats(store.events(input.sessionId));
    if (hasSessionStatsActivity(stats)) {
      rpc.notifyTopic(`session:${input.sessionId}`, "session/statsUpdated", { sessionId: input.sessionId, stats });
    }
  }

  return finalEntry;
}
