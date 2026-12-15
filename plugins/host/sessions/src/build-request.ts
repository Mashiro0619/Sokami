// Builds the model request of a step from the session's events: strict tool-batch message ordering,
// safe non-completed toolCall stripping, image fallback placeholders, and @session mention extraction.

import {
  isId,
  type ModelProviderId,
  type ResourceId,
  type SessionId,
  type StepId,
  type TurnId,
} from "@sokami/contracts";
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
import { collectSupersededTurns, projectActiveEvents } from "./fold-events.ts";
import type { TranscriptMessage, UserAttachment } from "./protocol.ts";
import { renderSystemPrompt } from "./system-prompt.ts";

/** Regex extracting frozen `@session` references (`@[Title](sokami-session:<ses_...>)`). */
export const SESSION_MENTION_RE = /@\[([^\]]*)\]\(sokami-session:(ses_[a-z0-9]+)\)/g;
export const MAX_SESSION_MENTIONS_PER_MESSAGE = 3;

/** Strips fenced Markdown code blocks so example mentions inside ```...``` do not trigger `@session` snapshots. */
function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "");
}

/** Extracts up to `maxMentions` (default 3) unique valid `SessionId`s referenced via `@[...](sokami-session:ses_...)` outside fenced code blocks. */
export function extractValidSessionMentionIds(
  text: string,
  excludeSessionId?: SessionId,
  maxMentions = MAX_SESSION_MENTIONS_PER_MESSAGE,
): SessionId[] {
  const limit = Math.max(0, maxMentions);
  if (limit === 0) return [];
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
    if (out.length >= limit) break;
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

/** Keep the recorded preview. A historical file reference may be unavailable even if its text survived. */
export function modelToolContent(body: {
  content: ModelContentPart[];
  missingResourceIds?: ResourceId[];
}): ModelContentPart[] {
  if (!body.missingResourceIds?.length) return body.content;
  return [
    ...body.content,
    {
      type: "text",
      text: `[Tool resources unavailable when this session was forked (${body.missingResourceIds.join(", ")}). Use the recorded preview.]`,
    },
  ];
}

/** Appends textual metadata for `paste` and `file` attachments onto the user message text sent to the model. */
export function formatUserTextWithAttachments(
  text: string,
  attachments?: readonly UserAttachment[],
  resolveBlobPath?: (resourceId: ResourceId) => string | undefined,
  missingResourceIds?: readonly ResourceId[],
): string {
  if (attachments === undefined || attachments.length === 0) return text;
  const blocks: string[] = [];
  if (text !== "") blocks.push(text);
  for (const att of attachments) {
    if (missingResourceIds?.includes(att.resourceId)) {
      blocks.push(
        `[Attachment ${JSON.stringify(att.filename ?? att.resourceId)} was unavailable when this session was forked.]`,
      );
      if (att.kind !== "paste" || att.inlineText === undefined) continue;
    }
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

/**
 * Static window-bootstrap context sources placed FIRST (and hoisted ahead of synthetic compaction / plan-clear reminders)
 * so cross-session / worktree / fresh-subagent / post-compaction Prompt Cache prefixes stay unbroken (F-P1-86).
 */
export const STATIC_WINDOW_BOOTSTRAP_SOURCES: ReadonlySet<string> = new Set([
  "project-rules",
  "skills-catalog",
  "memory-index",
  "mcp-catalog",
  "environment-shell",
]);

/** Volatile tail bootstrap sources that MUST stay after `STATIC_WINDOW_BOOTSTRAP_SOURCES` (F-P1-86). */
export const VOLATILE_WINDOW_BOOTSTRAP_SOURCES: ReadonlySet<string> = new Set(["environment", "permission-mode"]);

/** Alias preserved for callers checking which bootstrap sources hoist ahead of compaction / plan-clear reminders. */
export const WINDOW_BOOTSTRAP_CONTEXT_SOURCES: ReadonlySet<string> = STATIC_WINDOW_BOOTSTRAP_SOURCES;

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

/** Deterministic placeholder substituted when old inline images are evicted by the hysteresis byte budget. */
export const IMAGE_EVICTED_PLACEHOLDER = "[Earlier image omitted to preserve prompt cache and request size budget]";

/** High-water base64 byte budget triggering oldest-image eviction (25 MiB). */
export const DEFAULT_IMAGE_HIGH_WATER_BYTES = 25 * 1024 * 1024;

/** Low-water base64 byte target reached once eviction triggers (15 MiB), amortizing prefix shifts. */
export const DEFAULT_IMAGE_LOW_WATER_BYTES = 15 * 1024 * 1024;

/** High-water per-request image count cap triggering oldest-image eviction (F-P1-15). */
export const DEFAULT_IMAGE_HIGH_WATER_COUNT = 20;

/** Low-water per-request image count target reached once count eviction triggers (F-P1-15). */
export const DEFAULT_IMAGE_LOW_WATER_COUNT = 12;

/**
 * Monotonically replays cumulative inline base64 image bytes and image count from oldest to newest with true hysteresis:
 * only when the surviving byte count crosses `highWaterBytes` OR surviving image count crosses `highWaterCount`
 * does a batch drop oldest surviving images down to `<= lowWaterBytes` AND `<= lowWaterCount`.
 * Re-running on an appended prefix produces the exact same earlier eviction set, preserving Prompt Cache prefix bytes
 * between low-water and high-water marks.
 * During an active mid-turn tool loop whose latest assistant message carries a signed replay `thinking` block,
 * new eviction waves triggered by post-user `toolResult` images are deferred to the next turn boundary so
 * `prefixFingerprint` stays intact and Anthropic extended-thinking signatures are never stripped mid-turn.
 */
export function evictImagesWithHysteresis(
  messages: ModelMessage[],
  options?: {
    highWaterBytes?: number;
    lowWaterBytes?: number;
    highWaterCount?: number;
    lowWaterCount?: number;
  },
): ModelMessage[] {
  const highWater = options?.highWaterBytes ?? DEFAULT_IMAGE_HIGH_WATER_BYTES;
  const lowWater = Math.min(highWater, Math.max(0, options?.lowWaterBytes ?? DEFAULT_IMAGE_LOW_WATER_BYTES));
  const highWaterCount = Math.max(1, options?.highWaterCount ?? DEFAULT_IMAGE_HIGH_WATER_COUNT);
  const lowWaterCount = Math.min(highWaterCount, Math.max(0, options?.lowWaterCount ?? DEFAULT_IMAGE_LOW_WATER_COUNT));

  // Find whether we are mid-turn inside a tool loop with an active replayable thinking block.
  let scanLimit = messages.length;
  if (messages.at(-1)?.role === "toolResult") {
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    let hasReplayThinkingInOpenTurn = false;
    for (let i = lastUserIdx + 1; i < messages.length; i += 1) {
      const m = messages[i];
      if (
        m?.role === "assistant" &&
        m.output.replay !== undefined &&
        m.output.blocks.some((b) => b.type === "thinking")
      ) {
        hasReplayThinkingInOpenTurn = true;
        break;
      }
    }
    if (hasReplayThinkingInOpenTurn && lastUserIdx >= 0) {
      scanLimit = lastUserIdx + 1;
    }
  }

  interface ImageSlot {
    readonly msgIndex: number;
    readonly partIndex: number;
    readonly bytes: number;
  }
  const surviving: ImageSlot[] = [];
  const evicted = new Set<string>();
  let runningBytes = 0;

  const pushImage = (msgIndex: number, partIndex: number, bytes: number): void => {
    surviving.push({ msgIndex, partIndex, bytes });
    runningBytes += bytes;
    if (runningBytes > highWater || surviving.length > highWaterCount) {
      while (surviving.length > 0 && (runningBytes > lowWater || surviving.length > lowWaterCount)) {
        const oldest = surviving.shift();
        if (oldest === undefined) break;
        runningBytes -= oldest.bytes;
        evicted.add(`${oldest.msgIndex}:${oldest.partIndex}`);
      }
    }
  };

  for (let i = 0; i < scanLimit; i += 1) {
    const msg = messages[i];
    if (msg === undefined) continue;
    if (msg.role === "user" && msg.images !== undefined) {
      for (let j = 0; j < msg.images.length; j += 1) {
        const img = msg.images[j];
        if (img !== undefined) pushImage(i, j, img.data.length);
      }
    } else if (msg.role === "toolResult") {
      for (let j = 0; j < msg.content.length; j += 1) {
        const part = msg.content[j];
        if (part?.type === "image") pushImage(i, j, part.data.length);
      }
    }
  }
  if (evicted.size === 0) return messages;

  return messages.map((msg, i): ModelMessage => {
    if (msg.role === "user" && msg.images !== undefined && msg.images.length > 0) {
      const kept: ModelImagePart[] = [];
      let evictedCount = 0;
      for (let j = 0; j < msg.images.length; j += 1) {
        const img = msg.images[j];
        if (img === undefined) continue;
        if (evicted.has(`${i}:${j}`)) evictedCount += 1;
        else kept.push(img);
      }
      if (evictedCount === 0) return msg;
      const notices = Array.from({ length: evictedCount }, () => IMAGE_EVICTED_PLACEHOLDER).join("\n");
      const text = msg.text === "" ? notices : `${msg.text}\n\n${notices}`;
      return kept.length > 0 ? { role: "user", text, images: kept } : { role: "user", text };
    }
    if (msg.role === "toolResult") {
      let modified = false;
      const content: ModelContentPart[] = msg.content.map((part, j) => {
        if (part.type === "image" && evicted.has(`${i}:${j}`)) {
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
  const superseded = collectSupersededTurns(activeEvents, retryOf);
  const sources = new Map<StepId, Extract<ModelMessage, { role: "assistant" }>["source"]>();
  let lastCompaction: Extract<SessionEvent, { type: "compaction.completed" }> | undefined;

  for (const event of activeEvents) {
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
  // The log preserves completion order; providers receive the assistant's original call order.
  const resultsByCall = new Map<string, ModelMessage | undefined>();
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

  const applyClearAndPlan = (msg: ModelMessage, seq: number, clearPending: boolean): void => {
    messages.length = 0;
    resultsByCall.clear();
    if (clearPending) pendingCallIds.clear();
    resetTimelineForClear();
    messages.push(msg);
    bootstrapAnchor = { index: 0, afterSeq: seq, hoistedSources: new Set() };
  };

  const flushDeferred = (): void => {
    for (const result of resultsByCall.values()) if (result) messages.push(result);
    resultsByCall.clear();
    if (deferred.length === 0) return;
    for (const action of deferred) {
      if (action.kind === "clear_and_plan") {
        applyClearAndPlan(action.msg, action.seq, true);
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
        // Before the first real message/step of a compacted/cleared window, fold into index 0 only if no later
        // `beforeMessageIndex > 0` snapshot has been recorded yet so `rawTimeline` stays strictly monotonic.
        const hasLaterTimeline = rawTimeline.some((entry) => entry.beforeMessageIndex > 0);
        const idx =
          bootstrapAnchor !== undefined && !hasLaterTimeline && messages.length <= bootstrapAnchor.index + 1
            ? 0
            : messages.length;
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
      } else if (event.body.clearContext) {
        applyClearAndPlan(planMsg, event.seq, false);
      } else {
        messages.push(planMsg);
      }
    } else if (event.type === "user.message") {
      if (superseded.has(event.turnId)) continue;
      let text = formatUserTextWithAttachments(
        event.body.text,
        event.body.attachments,
        hydration?.resolveBlobPath,
        event.body.missingResourceIds,
      );
      const images: ModelImagePart[] = [];
      let imageAttCount = 0;
      if (event.body.attachments !== undefined) {
        for (const att of event.body.attachments) {
          if (att.kind !== "image" || event.body.missingResourceIds?.includes(att.resourceId)) continue;
          imageAttCount += 1;
          const part = hydration?.imageParts?.get(att.resourceId);
          if (part !== undefined) images.push(part);
        }
      }
      // Prevent empty user messages (HTTP 400 on Anthropic/Gemini) when switching from a vision model to text-only!
      if (hydration?.imageParts !== undefined && images.length < imageAttCount) {
        const missing = imageAttCount - images.length;
        const note = `[${missing} earlier image(s) not supplied: unavailable or outside the image budget.]`;
        text = text ? `${text}\n\n${note}` : note;
      } else if (text.trim() === "" && images.length === 0 && imageAttCount > 0) {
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
          resultsByCall.set(block.id, undefined);
        }
      }
    } else if (event.type === "executor.message") {
      if (superseded.has(event.turnId)) continue;
      const trimmed = event.body.text.trim();
      if (trimmed === "") continue;
      flushDeferred();
      closeBootstrapAnchorIfPast(event.seq);
      pendingCallIds = new Set();
      const label = event.body.executor.name ?? `${event.body.executor.kind}:${event.body.executor.id}`;
      const formattedText = `[Historical assistant reply via ${label}]:\n${event.body.text}`;
      const prev = messages[messages.length - 1];
      // Merge consecutive plain-text assistant turns so strict alternating APIs (Anthropic / Gemini) never reject with 400.
      if (prev !== undefined && prev.role === "assistant" && prev.output.blocks.every((b) => b.type !== "toolCall")) {
        messages[messages.length - 1] = {
          ...prev,
          output: {
            ...prev.output,
            blocks: [...prev.output.blocks, { type: "text", text: formattedText }],
          },
        };
      } else {
        messages.push({
          role: "assistant",
          output: {
            blocks: [{ type: "text", text: formattedText }],
            outcome: event.body.outcome,
          },
          source: {
            // Stable sentinel provider id (`mpr_` + 26 zero ULID chars) distinguished from user-configured providers.
            providerId: "mpr_00000000000000000000000000" as ModelProviderId,
            modelId: `${event.body.executor.kind}:${event.body.executor.id}`,
          },
        });
      }
    } else if (event.type === "tool.result") {
      if (superseded.has(event.turnId)) continue;
      // Drop orphaned tool results whose owning assistant(toolCall) is not in the active window!
      if (!pendingCallIds.has(event.body.callId)) continue;
      resultsByCall.set(event.body.callId, {
        role: "toolResult",
        toolCallId: event.body.callId,
        toolName: event.body.toolName,
        content: modelToolContent(event.body),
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
 * Extracts portable, intact user and assistant text messages from `events` (for cross-executor handoff).
 * Excludes superseded/rewound turns, reasoning/thinking blocks, native tool calls/results, and attachments.
 */
export function extractPortableTranscript(
  events: readonly SessionEvent[],
  options?: { excludeTurnId?: TurnId },
): TranscriptMessage[] {
  const activeEvents = projectActiveEvents(events);
  const superseded = collectSupersededTurns(activeEvents, options?.excludeTurnId);

  // Respect the active context window boundary (`compaction.completed` and `plan.adopted` with `clearContext: true`).
  let minSeq = 1;
  let lastCompaction: Extract<SessionEvent, { type: "compaction.completed" }> | undefined;
  let lastClearPlan: Extract<SessionEvent, { type: "plan.adopted" }> | undefined;
  for (const event of activeEvents) {
    if (event.type === "compaction.completed" && event.body.status === "completed") {
      lastCompaction = event;
      if (event.body.firstKeptSeq > minSeq) minSeq = event.body.firstKeptSeq;
    } else if (event.type === "plan.adopted" && event.body.clearContext) {
      if (event.turnId !== null && superseded.has(event.turnId)) continue;
      lastClearPlan = event;
      if (event.seq + 1 > minSeq) minSeq = event.seq + 1;
    }
  }

  const out: TranscriptMessage[] = [];
  if (
    lastCompaction !== undefined &&
    (lastClearPlan === undefined || lastCompaction.seq > lastClearPlan.seq) &&
    lastCompaction.body.summary.trim() !== ""
  ) {
    out.push({
      role: "assistant",
      text: `[Compacted conversation summary]:\n${lastCompaction.body.summary}`,
      createdAt: lastCompaction.createdAt,
    });
  } else if (lastClearPlan !== undefined && lastClearPlan.body.markdown.trim() !== "") {
    out.push({
      role: "user",
      text: `[Approved plan "${lastClearPlan.body.title}"]:\n${lastClearPlan.body.markdown}`,
      createdAt: lastClearPlan.createdAt,
    });
  }

  for (const event of activeEvents) {
    if (event.seq < minSeq) continue;
    if (event.type === "user.message") {
      if (superseded.has(event.turnId)) continue;
      const parts: string[] = [];
      if (event.body.text.trim() !== "") parts.push(event.body.text);
      for (const att of event.body.attachments ?? []) {
        if (att.kind === "paste" && att.inlineText !== undefined && att.inlineText.trim() !== "") {
          parts.push(att.inlineText);
        }
      }
      const combined = parts.join("\n\n");
      if (combined === "") continue;
      out.push({
        turnId: event.turnId,
        role: "user",
        text: combined,
        createdAt: event.createdAt,
      });
    } else if (event.type === "assistant.message") {
      if (superseded.has(event.turnId)) continue;
      const parts: string[] = [];
      for (const block of event.body.output.blocks) {
        if (block.type === "text" && block.text.trim() !== "") {
          parts.push(block.text);
        }
      }
      if (parts.length === 0) continue;
      out.push({
        turnId: event.turnId,
        role: "assistant",
        text: parts.join("\n\n"),
        createdAt: event.createdAt,
      });
    } else if (event.type === "executor.message") {
      if (superseded.has(event.turnId)) continue;
      if (event.body.text.trim() === "") continue;
      out.push({
        turnId: event.turnId,
        role: "assistant",
        text: event.body.text,
        createdAt: event.createdAt,
        executor: event.body.executor,
      });
    }
  }
  return out;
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
