// Builds the model request of a step from the session's events: strict tool-batch message ordering,
// safe non-completed toolCall stripping, image fallback placeholders, and @session mention extraction.

import { isId, type ResourceId, type SessionId, type StepId, type TurnId } from "@sokami/contracts";
import type {
  AssistantOutput,
  ModelContentPart,
  ModelImagePart,
  ModelMessage,
  ModelRequest,
  ModelToolDefinition,
  ModelToolTimelineEntry,
} from "@sokami/host-models/protocol";
import type { SessionEvent, StepSnapshot } from "./events.ts";
import { projectActiveEvents } from "./fold-events.ts";
import type { UserAttachment } from "./protocol.ts";
import { renderSystemPrompt } from "./system-prompt.ts";

/** Regex extracting frozen `@session` references (`@[Title](sokami-session:<ses_...>)`). */
export const SESSION_MENTION_RE = /@\[([^\]]*)\]\(sokami-session:(ses_[a-z0-9]+)\)/g;

/** Strips fenced Markdown code blocks so example mentions inside ```...``` do not trigger `@session` snapshots. */
function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "");
}

/** Extracts unique valid `SessionId`s referenced via `@[...](sokami-session:ses_...)` outside fenced code blocks. */
export function extractValidSessionMentionIds(text: string, excludeSessionId?: SessionId): SessionId[] {
  const cleaned = stripFencedCodeBlocks(text);
  const seen = new Set<SessionId>();
  const out: SessionId[] = [];
  for (const match of cleaned.matchAll(SESSION_MENTION_RE)) {
    const candidate = match[2];
    if (!isId("ses", candidate)) continue;
    if (excludeSessionId !== undefined && candidate === excludeSessionId) continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
  }
  return out;
}

/**
 * Normalizes an assistant output for replay:
 * - For `outcome !== "completed"` (interrupted / failed / truncated), strips all `toolCall` blocks so partial or
 *   unexecuted tool calls are NEVER replayed as `stopReason: "toolUse"` to any LLM API!
 * - Returns `undefined` when no model-visible content remains.
 */
function sanitizeAssistantOutputForReplay(output: AssistantOutput): AssistantOutput | undefined {
  if (output.outcome === "completed") {
    const hasContent = output.blocks.some(
      (block) => (block.type === "text" && block.text.trim() !== "") || block.type === "toolCall",
    );
    return hasContent ? output : undefined;
  }
  const safeBlocks = output.blocks.filter((block) => block.type !== "toolCall");
  const hasText = safeBlocks.some((block) => block.type === "text" && block.text.trim() !== "");
  if (!hasText) return undefined;
  if (safeBlocks.length === output.blocks.length) return output;
  // Drop native replay if blocks were stripped so block counts stay consistent.
  const { replay: _replay, ...rest } = output;
  return { ...rest, blocks: safeBlocks };
}

/** Escapes closing `<system-reminder>` tags inside untrusted/injected text so boundaries cannot be spoofed. */
export function formatSystemReminder(source: string, text: string): string {
  const safe = text.replaceAll("</system-reminder>", "&lt;/system-reminder&gt;");
  return `<system-reminder source="${source}">\n${safe}\n</system-reminder>`;
}

/** Appends textual metadata for `paste` and `file` attachments onto the user message text sent to the model. */
export function formatUserTextWithAttachments(
  text: string,
  attachments?: readonly UserAttachment[],
  resolveBlobPath?: (resourceId: ResourceId) => string | undefined,
): string {
  if (attachments === undefined || attachments.length === 0) return text;
  const blocks: string[] = [];
  if (text !== "") blocks.push(text);
  for (const att of attachments) {
    if (att.kind === "paste") {
      if (att.inlineText !== undefined) {
        const linesAttr = att.lineCount !== undefined ? ` lines="${att.lineCount}"` : "";
        const charsAttr = att.charCount !== undefined ? ` chars="${att.charCount}"` : "";
        blocks.push(`<pasted-text${linesAttr}${charsAttr}>\n${att.inlineText}\n</pasted-text>`);
      } else {
        const blobPath = resolveBlobPath?.(att.resourceId);
        blocks.push(
          `[Large pasted text (${att.lineCount ?? "?"} lines, ${att.sizeBytes} bytes, resourceId="${att.resourceId}")${
            blobPath !== undefined ? ` saved at ${blobPath}` : ""
          }. Call read({ resourceId: "${att.resourceId}", offset, limit }) if you need its full contents.]`,
        );
      }
    } else if (att.kind === "file") {
      const blobPath = resolveBlobPath?.(att.resourceId);
      blocks.push(
        `[Attached file "${att.filename ?? att.resourceId}" (${att.mimeType}, ${att.sizeBytes} bytes, resourceId="${att.resourceId}")${
          blobPath !== undefined ? ` at ${blobPath}` : ""
        }. Call read({ resourceId: "${att.resourceId}" }) to inspect its contents.]`,
      );
    }
  }
  return blocks.join("\n\n");
}

/** Optional hydration context for resolving image variants and resource blob paths when building requests. */
export interface HistoryHydration {
  imageParts?: ReadonlyMap<ResourceId, ModelImagePart>;
  resolveBlobPath?: (resourceId: ResourceId) => string | undefined;
}

/** Returns the most recently locked `system.snapshot` body in `events`, if any. */
export function latestSystemSnapshot(
  events: readonly SessionEvent[],
): { content: string; parts?: string[]; revision: string; source: "initial" | "refresh" } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i];
    if (evt?.type === "system.snapshot") return evt.body;
  }
  return undefined;
}

/** Static window-bootstrap context sources placed ahead of synthetic compaction / plan-clear reminders for KV-cache reuse. */
export const WINDOW_BOOTSTRAP_CONTEXT_SOURCES: ReadonlySet<string> = new Set([
  "project-rules",
  "skills-catalog",
  "memory-index",
  "mcp-catalog",
  "environment",
  "environment-shell",
]);

/** Resolves the stable root-session cache key shared by root turns, forks, subagents, and `prefix_replay` compactions. */
export function resolveSessionCacheKey(
  sessionId: SessionId,
  lookup: {
    summary(id: SessionId): { parentSessionId: SessionId | null } | undefined;
    events(id: SessionId): readonly SessionEvent[];
  },
): string {
  let current: SessionId = sessionId;
  const visited = new Set<SessionId>([current]);
  for (let hop = 0; hop < 32; hop += 1) {
    const sum = lookup.summary(current);
    if (sum !== undefined && sum.parentSessionId !== null && !visited.has(sum.parentSessionId)) {
      visited.add(sum.parentSessionId);
      current = sum.parentSessionId;
      continue;
    }
    if (sum !== undefined) {
      const forkEvent = lookup.events(current).find((evt) => evt.type === "session.forked");
      const fromId = forkEvent?.type === "session.forked" ? forkEvent.body.from.sessionId : undefined;
      if (fromId !== undefined && !visited.has(fromId)) {
        visited.add(fromId);
        current = fromId;
        continue;
      }
    }
    break;
  }
  return current;
}

/**
 * The messages `events` contribute to a request, in their order: user messages, incremental context reminders,
 * assistant messages (carrying text or completed tool calls), and tool results from every non-superseded turn.
 *
 * Guarantees valid LLM protocol message ordering across all 4 protocols:
 * 1. Every `tool.result` appears immediately after its owning `assistant(toolCall)` (any interleaved
 *    `context.message` / `plan.adopted` / `user.message` is flushed AFTER the tool batch finishes).
 * 2. Orphaned `tool.result`s whose owning `assistant` was cleared by `plan.adopted(clearContext: true)` or
 *    `compaction.completed` are dropped cleanly.
 * 3. Initial window-bootstrap `context.message` blocks (`turnId === null`, static sources) emitted right after a
 *    `compaction.completed` or `plan.adopted(clearContext: true)` are hoisted ahead of that synthetic summary so
 *    static prefixes (`AGENTS.md`, skills, memory, MCP catalog) keep hitting the prompt cache after window resets.
 * 4. Image-only user messages on text-only models receive a text placeholder instead of empty `""`.
 */
/** Deterministic placeholder substituted when old inline images are evicted by the hysteresis byte budget. */
export const IMAGE_EVICTED_PLACEHOLDER = "[Earlier image omitted to preserve prompt cache and request size budget]";

/** High-water base64 byte budget triggering oldest-image eviction (25 MiB). */
export const DEFAULT_IMAGE_HIGH_WATER_BYTES = 25 * 1024 * 1024;

/** Low-water base64 byte target reached once eviction triggers (15 MiB), amortizing prefix shifts. */
export const DEFAULT_IMAGE_LOW_WATER_BYTES = 15 * 1024 * 1024;

/**
 * Drops oldest inline base64 images when cumulative base64 bytes exceed `highWaterBytes`, stopping as soon as
 * remaining bytes fall to or below `lowWaterBytes`. Leaves `messages` untouched (same reference) below threshold.
 */
export function evictImagesWithHysteresis(
  messages: ModelMessage[],
  options?: { highWaterBytes?: number; lowWaterBytes?: number },
): ModelMessage[] {
  const highWater = options?.highWaterBytes ?? DEFAULT_IMAGE_HIGH_WATER_BYTES;
  const lowWater = Math.min(highWater, Math.max(0, options?.lowWaterBytes ?? DEFAULT_IMAGE_LOW_WATER_BYTES));
  let totalBytes = 0;
  for (const msg of messages) {
    if (msg.role === "user" && msg.images !== undefined) {
      for (const img of msg.images) totalBytes += img.data.length;
    } else if (msg.role === "toolResult") {
      for (const part of msg.content) {
        if (part.type === "image") totalBytes += part.data.length;
      }
    }
  }
  if (totalBytes <= highWater) return messages;

  let remaining = totalBytes;
  return messages.map((msg): ModelMessage => {
    if (remaining <= lowWater) return msg;
    if (msg.role === "user" && msg.images !== undefined && msg.images.length > 0) {
      const kept: ModelImagePart[] = [];
      let evictedCount = 0;
      for (const img of msg.images) {
        if (remaining > lowWater) {
          remaining -= img.data.length;
          evictedCount += 1;
        } else {
          kept.push(img);
        }
      }
      if (evictedCount === 0) return msg;
      const notices = Array.from({ length: evictedCount }, () => IMAGE_EVICTED_PLACEHOLDER).join("\n");
      const text = msg.text === "" ? notices : `${msg.text}\n\n${notices}`;
      return kept.length > 0 ? { role: "user", text, images: kept } : { role: "user", text };
    }
    if (msg.role === "toolResult") {
      let modified = false;
      const content: ModelContentPart[] = msg.content.map((part) => {
        if (part.type === "image" && remaining > lowWater) {
          remaining -= part.data.length;
          modified = true;
          return { type: "text", text: IMAGE_EVICTED_PLACEHOLDER };
        }
        return part;
      });
      return modified ? { ...msg, content } : msg;
    }
    return msg;
  });
}

/** Projects both active `messages` and optional mid-window `toolTimeline` (>= 2 distinct snapshots) from `events`. */
export function historyProjection(
  events: readonly SessionEvent[],
  retryOf?: TurnId,
  hydration?: HistoryHydration,
): { messages: ModelMessage[]; toolTimeline?: ModelToolTimelineEntry[] } {
  const activeEvents = projectActiveEvents(events);
  const superseded = new Set<TurnId>();
  if (retryOf !== undefined) superseded.add(retryOf);
  const sources = new Map<StepId, Extract<ModelMessage, { role: "assistant" }>["source"]>();
  let lastCompaction: Extract<SessionEvent, { type: "compaction.completed" }> | undefined;

  for (const event of activeEvents) {
    if (event.type === "turn.started" && event.body.retryOf !== undefined) superseded.add(event.body.retryOf);
    if (event.type === "step.started") {
      sources.set(event.body.stepId, { providerId: event.body.provider.id, modelId: event.body.model.modelId });
    }
    if (event.type === "compaction.completed" && event.body.status === "completed") {
      lastCompaction = event;
    }
  }

  const messages: ModelMessage[] = [];
  const minSeq = lastCompaction !== undefined ? lastCompaction.body.firstKeptSeq : 1;

  // Tracks distinct tool declarations aligned to message indices so providers supporting native mid-conversation
  // tool deltas can emit inline diffs without rewriting the leading tool declaration cache prefix.
  const rawTimeline: Array<{ beforeMessageIndex: number; tools: ModelToolDefinition[]; key: string }> = [];
  const recordTools = (beforeMessageIndex: number, tools: readonly ModelToolDefinition[]): void => {
    const key = JSON.stringify(tools);
    const last = rawTimeline[rawTimeline.length - 1];
    if (last !== undefined && last.beforeMessageIndex === beforeMessageIndex) {
      if (last.key === key) return;
      const prev = rawTimeline[rawTimeline.length - 2];
      if (prev !== undefined && prev.key === key) {
        rawTimeline.pop();
        return;
      }
      rawTimeline[rawTimeline.length - 1] = { beforeMessageIndex, tools: [...tools], key };
      return;
    }
    if (last !== undefined && last.key === key) return;
    rawTimeline.push({ beforeMessageIndex, tools: [...tools], key });
  };
  let preWindowTools: readonly ModelToolDefinition[] | undefined;
  for (const event of activeEvents) {
    if (event.seq >= minSeq) break;
    if (event.type === "tools.declared" && (event.turnId === null || !superseded.has(event.turnId))) {
      preWindowTools = event.body.tools;
    }
  }
  if (preWindowTools !== undefined) {
    recordTools(0, preWindowTools);
  }

  // Tracks an active synthetic window-reset anchor (`compaction` or `plan-approved` with `clearContext: true`)
  // so only the initial bootstrap `context.message` entries before the first post-reset step are hoisted ahead of it.
  let bootstrapAnchor: { index: number; afterSeq: number; hoistedSources: Set<string> } | undefined;

  if (lastCompaction !== undefined) {
    const fileParts: string[] = [];
    if (lastCompaction.body.readFiles.length > 0) {
      fileParts.push(`Previously read files:\n${lastCompaction.body.readFiles.map((f) => `- ${f}`).join("\n")}`);
    }
    if (lastCompaction.body.modifiedFiles.length > 0) {
      fileParts.push(
        `Previously modified files:\n${lastCompaction.body.modifiedFiles.map((f) => `- ${f}`).join("\n")}`,
      );
    }
    const checkpointText = [
      "Compacted conversation summary (earlier messages have been summarized to stay within context window):",
      "",
      lastCompaction.body.summary,
      ...fileParts,
    ].join("\n");
    messages.push({ role: "user", text: formatSystemReminder("compaction", checkpointText) });
    bootstrapAnchor = { index: 0, afterSeq: lastCompaction.seq, hoistedSources: new Set() };
  }

  const closeBootstrapAnchorIfPast = (seq: number): void => {
    if (bootstrapAnchor !== undefined && seq > bootstrapAnchor.afterSeq) {
      bootstrapAnchor = undefined;
    }
  };

  type DeferredAction =
    | { kind: "message"; msg: ModelMessage; seq: number; bootstrapSource?: string }
    | { kind: "clear_and_plan"; msg: ModelMessage; seq: number }
    | { kind: "tools"; tools: readonly ModelToolDefinition[] };
  let pendingCallIds = new Set<string>();
  const activeCallIds = new Set<string>();
  const deferred: DeferredAction[] = [];

  const resetTimelineForClear = (): void => {
    const latest = rawTimeline[rawTimeline.length - 1];
    rawTimeline.length = 0;
    if (latest !== undefined) {
      rawTimeline.push({ beforeMessageIndex: 0, tools: latest.tools, key: latest.key });
    }
  };

  const pushOrHoist = (msg: ModelMessage, seq: number, bootstrapSource?: string): void => {
    if (
      bootstrapSource !== undefined &&
      bootstrapAnchor !== undefined &&
      seq > bootstrapAnchor.afterSeq &&
      !bootstrapAnchor.hoistedSources.has(bootstrapSource)
    ) {
      const insertAt = bootstrapAnchor.index;
      messages.splice(insertAt, 0, msg);
      for (const entry of rawTimeline) {
        if (entry.beforeMessageIndex > insertAt) entry.beforeMessageIndex += 1;
      }
      bootstrapAnchor.index += 1;
      bootstrapAnchor.hoistedSources.add(bootstrapSource);
      return;
    }
    messages.push(msg);
  };

  const flushDeferred = (): void => {
    if (deferred.length === 0) return;
    for (const action of deferred) {
      if (action.kind === "clear_and_plan") {
        messages.length = 0;
        activeCallIds.clear();
        pendingCallIds.clear();
        resetTimelineForClear();
        messages.push(action.msg);
        bootstrapAnchor = { index: 0, afterSeq: action.seq, hoistedSources: new Set() };
      } else if (action.kind === "tools") {
        recordTools(messages.length, action.tools);
      } else {
        pushOrHoist(action.msg, action.seq, action.bootstrapSource);
      }
    }
    deferred.length = 0;
  };

  for (const event of activeEvents) {
    if (event.seq < minSeq) continue;

    if (event.type === "tools.declared") {
      if (event.turnId !== null && superseded.has(event.turnId)) continue;
      if (pendingCallIds.size > 0) {
        deferred.push({ kind: "tools", tools: event.body.tools });
      } else {
        // Before the first real message/step of a compacted/cleared window, fold into index 0 so the leading tool list matches window start.
        const idx = bootstrapAnchor !== undefined ? 0 : messages.length;
        recordTools(idx, event.body.tools);
      }
    } else if (event.type === "step.started") {
      if (!superseded.has(event.turnId)) {
        closeBootstrapAnchorIfPast(event.seq);
      }
    } else if (event.type === "plan.adopted") {
      if (event.turnId !== null && superseded.has(event.turnId)) continue;
      const planMsg: ModelMessage = {
        role: "user",
        text: formatSystemReminder(
          "plan-approved",
          `Approved implementation plan ("${event.body.title}"):\n\n${event.body.markdown}`,
        ),
      };
      if (pendingCallIds.size > 0) {
        deferred.push({ kind: event.body.clearContext ? "clear_and_plan" : "message", msg: planMsg, seq: event.seq });
      } else {
        if (event.body.clearContext) {
          messages.length = 0;
          activeCallIds.clear();
          resetTimelineForClear();
          messages.push(planMsg);
          bootstrapAnchor = { index: 0, afterSeq: event.seq, hoistedSources: new Set() };
        } else {
          messages.push(planMsg);
        }
      }
    } else if (event.type === "user.message") {
      if (superseded.has(event.turnId)) continue;
      let text = formatUserTextWithAttachments(event.body.text, event.body.attachments, hydration?.resolveBlobPath);
      const images: ModelImagePart[] = [];
      let imageAttCount = 0;
      if (event.body.attachments !== undefined) {
        for (const att of event.body.attachments) {
          if (att.kind !== "image") continue;
          imageAttCount += 1;
          const part = hydration?.imageParts?.get(att.resourceId);
          if (part !== undefined) images.push(part);
        }
      }
      // Prevent empty user messages (HTTP 400 on Anthropic/Gemini) when switching from a vision model to text-only!
      if (text.trim() === "" && images.length === 0 && imageAttCount > 0) {
        text = `[${imageAttCount} attached image(s) omitted because the active model does not support image input.]`;
      }
      const msg: ModelMessage = {
        role: "user",
        text,
        ...(images.length > 0 ? { images } : {}),
      };
      if (pendingCallIds.size > 0) {
        deferred.push({ kind: "message", msg, seq: event.seq });
      } else {
        closeBootstrapAnchorIfPast(event.seq);
        messages.push(msg);
      }
    } else if (event.type === "context.message") {
      if (event.turnId !== null && superseded.has(event.turnId)) continue;
      const msg: ModelMessage = {
        role: "user",
        text: formatSystemReminder(event.body.source, event.body.text),
      };
      const bootstrapSource =
        event.turnId === null && WINDOW_BOOTSTRAP_CONTEXT_SOURCES.has(event.body.source)
          ? event.body.source
          : undefined;
      if (pendingCallIds.size > 0) {
        deferred.push({
          kind: "message",
          msg,
          seq: event.seq,
          ...(bootstrapSource === undefined ? {} : { bootstrapSource }),
        });
      } else {
        pushOrHoist(msg, event.seq, bootstrapSource);
      }
    } else if (event.type === "assistant.message") {
      if (superseded.has(event.turnId)) continue;
      flushDeferred();
      closeBootstrapAnchorIfPast(event.seq);
      const sanitized = sanitizeAssistantOutputForReplay(event.body.output);
      if (sanitized === undefined) continue;
      const source = sources.get(event.body.stepId);
      if (source === undefined) throw new Error(`No step.started for the assistant message at seq ${event.seq}`);
      messages.push({ role: "assistant", output: sanitized, source });
      pendingCallIds = new Set();
      for (const block of sanitized.blocks) {
        if (block.type === "toolCall" && block.id !== "") {
          pendingCallIds.add(block.id);
          activeCallIds.add(block.id);
        }
      }
    } else if (event.type === "tool.result") {
      if (superseded.has(event.turnId)) continue;
      // Drop orphaned tool results whose owning assistant(toolCall) is not in the active window!
      if (!activeCallIds.has(event.body.callId)) continue;
      messages.push({
        role: "toolResult",
        toolCallId: event.body.callId,
        toolName: event.body.toolName,
        content: event.body.content,
        isError: event.body.isError,
        durationMs: event.body.durationMs,
      });
      pendingCallIds.delete(event.body.callId);
      if (pendingCallIds.size === 0) {
        flushDeferred();
      }
    }
  }

  flushDeferred();
  const boundedMessages = evictImagesWithHysteresis(messages);
  if (rawTimeline.length >= 2) {
    return {
      messages: boundedMessages,
      toolTimeline: rawTimeline.map(({ beforeMessageIndex, tools }) => ({ beforeMessageIndex, tools })),
    };
  }
  return { messages: boundedMessages };
}

/**
 * The messages `events` contribute to a request, in their order.
 * Delegates to `historyProjection` (including window-bootstrap hoisting and hysteresis image eviction).
 */
export function historyMessages(
  events: readonly SessionEvent[],
  retryOf?: TurnId,
  hydration?: HistoryHydration,
): ModelMessage[] {
  return historyProjection(events, retryOf, hydration).messages;
}

/** Returns the most recently recorded tool declarations in the active timeline of `events`, if any. */
export function lastDeclaredTools(events: readonly SessionEvent[]): readonly ModelToolDefinition[] | undefined {
  const activeEvents = projectActiveEvents(events);
  for (let i = activeEvents.length - 1; i >= 0; i--) {
    const event = activeEvents[i];
    if (event?.type === "tools.declared") return event.body.tools;
  }
  return undefined;
}

/** The request a `step.started` body stands for, given messages, optional tools, locked system prompt, cache key, static system segments, and optional mid-window tool timeline. */
export function stepRequest(
  step: StepSnapshot,
  messages: ModelMessage[],
  tools?: readonly ModelToolDefinition[],
  lockedSystemPrompt?: string,
  cacheKey?: string,
  systemParts?: readonly string[],
  toolTimeline?: readonly ModelToolTimelineEntry[],
): ModelRequest {
  return {
    modelId: step.model.id,
    protocol: step.provider.protocol,
    system:
      lockedSystemPrompt ??
      renderSystemPrompt(step.promptVersion, { date: step.date, os: step.os, project: step.project }),
    ...(systemParts !== undefined && systemParts.length >= 2 ? { systemParts: [...systemParts] } : {}),
    messages,
    ...(tools !== undefined && tools.length > 0 ? { tools: [...tools] } : {}),
    ...(toolTimeline !== undefined && toolTimeline.length >= 2 ? { toolTimeline: [...toolTimeline] } : {}),
    ...(cacheKey !== undefined && cacheKey !== "" ? { cacheKey } : {}),
    reasoning: step.reasoning,
    maxOutputTokens: step.maxOutputTokens,
  };
}
