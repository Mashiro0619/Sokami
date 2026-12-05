// Deterministic prompt-cache prefix fingerprinting and Cache-Break attribution diagnostics.

import { createHash } from "node:crypto";
import type {
  CacheRetention,
  ModelMessage,
  ModelRequest,
  ModelToolDefinition,
  ModelUsage,
} from "@sokami/host-models/protocol";
import type { CacheBreakDiagnostic } from "./protocol.ts";

/** Minimum previous step prompt tokens before a low cache-read ratio is flagged as a cache break. */
export const CACHE_BREAK_MIN_PREV_PROMPT_TOKENS = 4096;

/** Cache-read share below which an established warm prefix is treated as broken (`cacheRead < prevPrompt * 0.5`). */
export const CACHE_BREAK_DROP_RATIO = 0.5;

const MAX_REPORTED_TOOL_NAMES = 16;

export interface RequestCacheFingerprint {
  readonly toolsHash: string;
  readonly toolHashes: ReadonlyMap<string, string>;
  readonly systemHash: string;
  readonly messageHashes: readonly string[];
  readonly params: {
    readonly modelId: string;
    readonly protocol: string;
    readonly reasoning: string;
    readonly toolChoice: string;
    readonly cacheKey: string;
    readonly cacheRetention: CacheRetention;
  };
  readonly timestamp: number;
}

export interface SettledStepFingerprint extends RequestCacheFingerprint {
  readonly promptTokens: number;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function hashTool(tool: ModelToolDefinition): string {
  return sha256(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }));
}

function hashMessage(message: ModelMessage): string {
  if (message.role === "user") {
    const imgHashes = message.images?.map((img) => `${img.mimeType}:${sha256(img.data)}`);
    return sha256(JSON.stringify({ role: "user", text: message.text, images: imgHashes }));
  }
  if (message.role === "toolResult") {
    const parts = message.content.map((part) =>
      part.type === "text" ? { t: part.text } : { m: part.mimeType, h: sha256(part.data) },
    );
    return sha256(
      JSON.stringify({
        role: "toolResult",
        callId: message.toolCallId,
        toolName: message.toolName,
        isError: message.isError,
        parts,
      }),
    );
  }
  // Ignore transient `usage`/`timing` when fingerprinting assistant replay so only model-visible blocks participate.
  return sha256(
    JSON.stringify({
      role: "assistant",
      source: message.source,
      outcome: message.output.outcome,
      blocks: message.output.blocks,
      replay: message.output.replay?.data ?? null,
    }),
  );
}

/** Computes 4 orthogonal prefix fingerprints (`tools`, `system`, per-message `messages[]`, and `params`) for a step request. */
export function fingerprintModelRequest(
  request: ModelRequest,
  options: { cacheRetention: CacheRetention; timestamp: number; nativeToolTimeline?: boolean },
): RequestCacheFingerprint {
  const leadingTools =
    options.nativeToolTimeline === true && request.toolTimeline !== undefined && request.toolTimeline.length >= 2
      ? (request.toolTimeline[0]?.tools ?? request.tools ?? [])
      : (request.tools ?? []);
  const toolHashes = new Map<string, string>();
  const orderedPairs: string[] = [];
  for (const tool of leadingTools) {
    const h = hashTool(tool);
    toolHashes.set(tool.name, h);
    orderedPairs.push(`${tool.name}:${h}`);
  }
  const systemSource =
    request.systemParts !== undefined && request.systemParts.length >= 2
      ? JSON.stringify(request.systemParts)
      : request.system;
  return {
    toolsHash: sha256(orderedPairs.join("\n")),
    toolHashes,
    systemHash: sha256(systemSource),
    messageHashes: request.messages.map(hashMessage),
    params: {
      modelId: request.modelId,
      protocol: request.protocol ?? "",
      reasoning: request.reasoning,
      toolChoice: request.toolChoice ?? "",
      cacheKey: request.cacheKey ?? "",
      cacheRetention: options.cacheRetention,
    },
    timestamp: options.timestamp,
  };
}

function toNonNegInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** Sums prompt-side tokens (`input + cacheRead + cacheWrite`). */
export function promptTokensOf(usage: ModelUsage): number {
  return toNonNegInt(usage.inputTokens) + toNonNegInt(usage.cacheReadTokens) + toNonNegInt(usage.cacheWriteTokens);
}

/**
 * Classifies an unexpected cache-hit drop between two consecutive settled steps of the same window.
 * Returns `undefined` when caching is disabled, the previous prefix is tiny (`< 4096` tokens), or hit rate stays `>= 50%`.
 */
export function detectCacheBreak(
  prev: SettledStepFingerprint,
  current: RequestCacheFingerprint,
  usage: ModelUsage,
): CacheBreakDiagnostic | undefined {
  if (current.params.cacheRetention === "none") return undefined;
  const prevPromptTokens = toNonNegInt(prev.promptTokens);
  if (prevPromptTokens < CACHE_BREAK_MIN_PREV_PROMPT_TOKENS) return undefined;
  const cacheReadTokens = toNonNegInt(usage.cacheReadTokens);
  const cacheWriteTokens = toNonNegInt(usage.cacheWriteTokens);
  const inputTokens = toNonNegInt(usage.inputTokens);
  if (cacheReadTokens >= prevPromptTokens * CACHE_BREAK_DROP_RATIO) return undefined;

  const base = {
    prevPromptTokens,
    cacheReadTokens,
    cacheWriteTokens,
    inputTokens,
    elapsedMs: toNonNegInt(current.timestamp - prev.timestamp),
  };

  const changedParams: string[] = [];
  if (prev.params.modelId !== current.params.modelId) changedParams.push("model");
  if (prev.params.protocol !== current.params.protocol) changedParams.push("protocol");
  if (prev.params.reasoning !== current.params.reasoning) changedParams.push("reasoning");
  if (prev.params.toolChoice !== current.params.toolChoice) changedParams.push("toolChoice");
  if (prev.params.cacheKey !== current.params.cacheKey) changedParams.push("cacheKey");
  if (prev.params.cacheRetention !== current.params.cacheRetention) changedParams.push("cacheRetention");
  if (changedParams.length > 0) {
    return { reason: "params_changed", ...base, changedParams };
  }

  if (prev.toolsHash !== current.toolsHash) {
    const addedTools: string[] = [];
    const removedTools: string[] = [];
    const modifiedTools: string[] = [];
    for (const [name, h] of current.toolHashes) {
      const oldH = prev.toolHashes.get(name);
      if (oldH === undefined) addedTools.push(name);
      else if (oldH !== h) modifiedTools.push(name);
    }
    for (const name of prev.toolHashes.keys()) {
      if (!current.toolHashes.has(name)) removedTools.push(name);
    }
    return {
      reason: "tools_changed",
      ...base,
      ...(addedTools.length > 0 ? { addedTools: addedTools.slice(0, MAX_REPORTED_TOOL_NAMES) } : {}),
      ...(removedTools.length > 0 ? { removedTools: removedTools.slice(0, MAX_REPORTED_TOOL_NAMES) } : {}),
      ...(modifiedTools.length > 0 ? { modifiedTools: modifiedTools.slice(0, MAX_REPORTED_TOOL_NAMES) } : {}),
    };
  }

  if (prev.systemHash !== current.systemHash) {
    return { reason: "system_changed", ...base };
  }

  const shared = Math.min(prev.messageHashes.length, current.messageHashes.length);
  for (let i = 0; i < shared; i += 1) {
    if (prev.messageHashes[i] !== current.messageHashes[i]) {
      return { reason: "prefix_mutated", ...base, firstDiffIndex: i };
    }
  }
  if (current.messageHashes.length < prev.messageHashes.length) {
    return { reason: "prefix_mutated", ...base, firstDiffIndex: current.messageHashes.length };
  }

  return { reason: "ttl_or_upstream_evicted", ...base };
}
