// Dual-metric Context Inspector (zero external tokenizer dependencies):
// 1. Authoritative total: latest valid provider `usage` anchor (including anchor output tokens) + estimated tail tokens.
// 2. 6-category real-time breakdown: systemPrompt, rulesAndEnv, toolDefinitions, conversation, toolOutputs, attachments.
// 3. Reconstructed prompt & message preview so "what you see is what the model sees".

import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ModelId, ResourceId } from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type { ModelMessage, ModelToolDefinition, ModelToolTimelineEntry } from "@sokami/host-models/protocol";
import {
  formatSystemReminder,
  formatUserTextWithAttachments,
  historyProjection,
  lastDeclaredTools,
  latestSystemSnapshot,
  modelToolContent,
} from "./build-request.ts";
import type { SessionEvent } from "./events.ts";
import { collectSupersededTurns, projectActiveEvents } from "./fold-events.ts";
import type { ContextBucketBreakdown, ContextInspection, ContextUsageSummary } from "./protocol.ts";

/** Zero-dep heuristic token estimator calibrated for mixed ASCII + CJK text (`ceil(ascii/4 + nonAscii/1.5)`). */
export function estimateTextTokens(text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) units += tokenUnits(text.charCodeAt(i));
  return Math.ceil(units / 12);
}

// Twelfths of a token per UTF-16 unit, shared by inspection and transcript segmentation.
function tokenUnits(code: number): number {
  return code < 128 ? 3 : 8;
}

export function* splitTextByTokens(text: string, limit: number): Generator<string> {
  if (limit < 2) throw new RangeError("Token limit must fit at least one full character");
  let start = 0;
  let offset = 0;
  let units = 0;
  for (const character of text) {
    const next = tokenUnits(character.charCodeAt(0)) * character.length;
    if (units + next > limit * 12) {
      yield text.slice(start, offset);
      start = offset;
      units = 0;
    }
    offset += character.length;
    units += next;
  }
  if (start < text.length) yield text.slice(start);
}

export function nativeToolTimeline(
  models: Pick<ModelService, "getModel" | "getProvider">,
  modelId: ModelId,
  protocol?: string | null,
): boolean {
  const m = models.getModel(modelId);
  if (m === undefined) return false;
  const p = models.getProvider(m.providerId);
  const merged: Record<string, unknown> = { ...(p?.compat ?? {}), ...(m.compat ?? {}) };
  if (merged.supportsMidConvoSystemMessages !== true) return false;
  const proto = protocol ?? m.protocol ?? p?.protocol;
  if (proto === "anthropic-messages") return merged.supportsMidConvoToolChanges === true;
  if (proto === "openai-responses") return merged.supportsAdditionalTools === true;
  if (proto === "openai-completions") return merged.supportsMidConvoToolAdditions === true;
  return false;
}

/** Compute the input envelope from the projected request, including synthetic messages and tool changes. */
export function estimateProjectedInput(
  input: {
    system: string;
    messages: readonly ModelMessage[];
    tools?: readonly ModelToolDefinition[];
    toolTimeline?: readonly ModelToolTimelineEntry[];
  },
  nativeTimeline = false,
) {
  const timeline =
    nativeTimeline && input.toolTimeline && input.toolTimeline.length >= 2 && input.toolTimeline[0]?.tools.length
      ? input.toolTimeline
      : undefined;
  const definitions = timeline?.[0]?.tools ?? input.tools ?? [];
  const countTools = (tools: readonly ModelToolDefinition[]) =>
    tools.length ? estimateTextTokens(JSON.stringify(tools)) + tools.length * 8 : 0;
  let tools = countTools(definitions);
  if (timeline) {
    let previous = new Map(definitions.map((t) => [t.name, JSON.stringify(t)]));
    for (const entry of timeline.slice(1)) {
      const next = new Map(entry.tools.map((t) => [t.name, JSON.stringify(t)]));
      tools += countTools(entry.tools.filter((t) => next.get(t.name) !== previous.get(t.name)));
      for (const name of previous.keys()) if (!next.has(name)) tools += estimateTextTokens(name) + 4;
      previous = next;
    }
  }
  return (
    estimateTextTokens(input.system) +
    4 +
    tools +
    input.messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
  );
}

/** Patch-based image token estimate (`min(2500, ceil(w/32) * ceil(h/32))`, fallback 1600 when dimensions unknown). */
export function estimateImageTokens(width?: number | null, height?: number | null): number {
  if (width === undefined || width === null || height === undefined || height === null || width <= 0 || height <= 0) {
    return 1600;
  }
  return Math.min(2500, Math.ceil(width / 32) * Math.ceil(height / 32));
}

const IMAGE_DIM_CACHE = new WeakMap<object, number>();
const IMAGE_HEADER_BASE64_CHARS = 8192;

/** Fast header-only dimension decoder for base64-encoded PNG, JPEG, GIF, and WebP images (F-P1-15). */
export function parseBase64ImageDimensions(data: string): { width: number; height: number } | undefined {
  if (data.length < 16) return undefined;
  const sliceLen = Math.min(data.length, IMAGE_HEADER_BASE64_CHARS);
  const alignedLen = sliceLen - (sliceLen % 4);
  if (alignedLen < 16) return undefined;
  let buf: Buffer;
  try {
    buf = Buffer.from(data.slice(0, alignedLen), "base64");
  } catch {
    return undefined;
  }
  if (buf.length < 10) return undefined;

  // PNG: 8-byte signature + IHDR length(4) + "IHDR"(4) + width(4 BE) + height(4 BE)
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[12] === 0x49 &&
    buf[13] === 0x48 &&
    buf[14] === 0x44 &&
    buf[15] === 0x52
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }

  // GIF: "GIF87a" / "GIF89a" + width(2 LE) + height(2 LE)
  if (
    buf.length >= 10 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width > 0 && height > 0) return { width, height };
  }

  // WebP: "RIFF" + size(4) + "WEBP" + chunk ("VP8X" | "VP8 " | "VP8L")
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + ((buf[24] ?? 0) | ((buf[25] ?? 0) << 8) | ((buf[26] ?? 0) << 16));
      const height = 1 + ((buf[27] ?? 0) | ((buf[28] ?? 0) << 8) | ((buf[29] ?? 0) << 16));
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height };
    }
  }

  // JPEG: SOI (FF D8) followed by marker segments until SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= buf.length) {
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset] ?? 0;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone markers
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) return { width, height };
      }
      offset += segLen;
    }
  }

  return undefined;
}

/** Estimates tokens for an inline base64 image part using decoded header dimensions (cached per part object). */
export function estimateImagePartTokens(part: { readonly data: string }): number {
  const cached = IMAGE_DIM_CACHE.get(part);
  if (cached !== undefined) return cached;
  const dims = parseBase64ImageDimensions(part.data);
  const tokens = dims !== undefined ? estimateImageTokens(dims.width, dims.height) : estimateImageTokens();
  IMAGE_DIM_CACHE.set(part, tokens);
  return tokens;
}

/** Estimates model tokens for one `ModelMessage` cleanly (without stringifying base64 images or replay metadata). */
export function estimateMessageTokens(msg: ModelMessage): number {
  let tokens = 4;
  if (msg.role === "user") {
    tokens += estimateTextTokens(msg.text);
    if (msg.images !== undefined) {
      for (const img of msg.images) tokens += estimateImagePartTokens(img);
    }
  } else if (msg.role === "assistant") {
    for (const block of msg.output.blocks) {
      tokens += 4;
      if (block.type === "text") tokens += estimateTextTokens(block.text);
      else if (block.type === "thinking") tokens += estimateTextTokens(block.text);
      else if (block.type === "toolCall") {
        tokens += estimateTextTokens(block.name) + estimateTextTokens(JSON.stringify(block.arguments));
      }
    }
  } else if (msg.role === "toolResult") {
    tokens += estimateTextTokens(msg.toolName);
    for (const part of msg.content) {
      tokens += 4;
      if (part.type === "text") tokens += estimateTextTokens(part.text);
      else tokens += estimateImagePartTokens(part);
    }
  }
  return tokens;
}

/**
 * Returns the floor sequence number below/at which prior provider `usage` snapshots are invalidated
 * (i.e. pre-compaction `assistant.message` events kept inside `[firstKeptSeq, compaction.completed.seq)` must NEVER
 * anchor the post-compaction token ring at ~100%!).
 */
export function latestUsageAnchorFloorSeq(events: readonly SessionEvent[]): number {
  const activeEvents = projectActiveEvents(events);
  for (let i = activeEvents.length - 1; i >= 0; i--) {
    const evt = activeEvents[i];
    if (evt === undefined) continue;
    if (evt.type === "compaction.completed" && evt.body.status === "completed") {
      return evt.seq;
    }
    if (evt.type === "plan.adopted" && evt.body.clearContext) {
      return evt.seq;
    }
  }
  return 0;
}

const ATTACHMENT_CONTEXT_SOURCES = new Set(["session-reference", "mcp-resource", "attachment"]);

function isAttachmentContextSource(source: string): boolean {
  return ATTACHMENT_CONTEXT_SOURCES.has(source) || source.startsWith("attachment:");
}

/** Calibrates integer bucket counts proportionally to match `targetTotal` using largest-remainder rounding. */
function calibrateBucketTokens(rawTokens: readonly number[], targetTotal: number): number[] {
  const sum = rawTokens.reduce((acc, v) => acc + v, 0);
  if (sum <= 0 || targetTotal <= 0) return rawTokens.map(() => 0);
  if (sum === targetTotal) return [...rawTokens];
  const exact = rawTokens.map((v) => (v * targetTotal) / sum);
  const floors = exact.map((v) => Math.floor(v));
  let remainder = targetTotal - floors.reduce((acc, v) => acc + v, 0);
  const order = exact
    .map((v, idx) => ({ idx, frac: v - (floors[idx] ?? 0) }))
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let i = 0; i < order.length && remainder > 0; i++) {
    const slot = order[i];
    if (slot !== undefined) {
      floors[slot.idx] = (floors[slot.idx] ?? 0) + 1;
      remainder -= 1;
    }
  }
  return floors;
}

/** Returns the active window start sequence number (after the latest compaction or clear-context plan adoption). */
export function activeWindowBoundarySeq(events: readonly SessionEvent[]): number {
  const activeEvents = projectActiveEvents(events);
  for (let i = activeEvents.length - 1; i >= 0; i--) {
    const evt = activeEvents[i];
    if (evt === undefined) continue;
    if (evt.type === "compaction.completed" && evt.body.status === "completed") {
      return Math.max(0, evt.body.firstKeptSeq - 1);
    }
    if (evt.type === "plan.adopted" && evt.body.clearContext) {
      return evt.seq - 1;
    }
  }
  return 0;
}

/**
 * Extracts rule file paths from `# Instructions from <path>` headers inside active `project-rules` messages
 * (scoped to the current active context window and skipping superseded retried turns!).
 * When `baseRoot` is supplied, repo-relative headers (e.g. `AGENTS.md`, `docs/AGENTS.md`) are resolved against
 * `baseRoot` (and canonicalized via `realpathSync.native` when present on disk) so deduplication matches `discover*Rules`.
 */
export function extractLoadedRulePaths(events: readonly SessionEvent[], baseRoot?: string): string[] {
  const activeEvents = projectActiveEvents(events);
  const boundarySeq = activeWindowBoundarySeq(activeEvents);
  const superseded = collectSupersededTurns(activeEvents);
  let resolvedBase: string | null = null;
  if (baseRoot !== undefined && baseRoot !== "") {
    try {
      resolvedBase = realpathSync.native(resolve(baseRoot));
    } catch {
      resolvedBase = resolve(baseRoot);
    }
  }
  const paths: string[] = [];
  const seen = new Set<string>();
  const re = /^# Instructions from (.+?)(?: \(truncated\))?$/gm;
  for (const event of activeEvents) {
    if (event.seq <= boundarySeq) continue;
    if (event.type !== "context.message" || event.body.source !== "project-rules") continue;
    if (event.turnId !== null && superseded.has(event.turnId)) continue;
    for (const match of event.body.text.matchAll(re)) {
      const raw = match[1]?.trim();
      if (raw === undefined || raw === "") continue;
      let resolved = raw;
      if (resolvedBase !== null && !isAbsolute(raw)) {
        const candidate = resolve(resolvedBase, raw);
        try {
          resolved = realpathSync.native(candidate);
        } catch {
          resolved = candidate;
        }
      }
      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (!seen.has(key)) {
        seen.add(key);
        paths.push(resolved);
      }
    }
  }
  return paths;
}

/** Computes cumulative unique `readFiles` and `modifiedFiles` across compaction history and tool results. */
export function collectTrackedFiles(events: readonly SessionEvent[]): { readFiles: string[]; modifiedFiles: string[] } {
  const activeEvents = projectActiveEvents(events);
  const readSet = new Set<string>();
  const modSet = new Set<string>();
  for (const event of activeEvents) {
    if (event.type === "compaction.completed" && event.body.status === "completed") {
      for (const f of event.body.readFiles) readSet.add(f);
      for (const f of event.body.modifiedFiles) modSet.add(f);
    } else if (event.type === "tool.result" && !event.body.isError) {
      const details = event.body.details;
      const pathVal = typeof details?.path === "string" ? details.path : undefined;
      if (pathVal !== undefined && pathVal !== "") {
        if (event.body.toolName === "write" || event.body.toolName === "edit") {
          modSet.add(pathVal);
        } else if (event.body.toolName === "read") {
          readSet.add(pathVal);
        }
      }
    }
  }
  return { readFiles: [...readSet], modifiedFiles: [...modSet] };
}

export interface InspectContextInput {
  events: readonly SessionEvent[];
  contextWindow: number;
  currentSystemPrompt: string;
  currentSystemRevision: string | null;
  currentTools: readonly ModelToolDefinition[];
  nativeTimeline?: boolean;
  resolveBlobPath?: (resourceId: ResourceId) => string | undefined;
  /** Workspace root used to resolve relative rule file paths so desktop `showItemInFolder` receives absolute paths. */
  ruleBaseRoot?: string;
}

/** A new turn needs just the provider's measured prefix plus the events since that reply.
 * Do not project a partial transcript: its assistant step and tool declarations may precede it. */
export function estimateAnchoredInput(
  events: readonly SessionEvent[],
  resolveBlobPath?: InspectContextInput["resolveBlobPath"],
) {
  const index = events.findLastIndex((e) => e.type === "assistant.message");
  if (index < 0) return;
  const tail = events.slice(index);
  if (tail.some((e) => e.type === "session.rewound")) return;
  return measureEvents(tail, resolveBlobPath).anchoredTokens;
}

function measureEvents(events: readonly SessionEvent[], resolveBlobPath: InspectContextInput["resolveBlobPath"]) {
  const boundarySeq = activeWindowBoundarySeq(events);
  const anchorFloorSeq = latestUsageAnchorFloorSeq(events);
  const superseded = collectSupersededTurns(events);

  // 1. Find latest valid provider usage anchor STRICTLY AFTER `anchorFloorSeq` (skipping pre-compaction kept messages & superseded turns!).
  // Include the anchor assistant message's own `outputTokens` because that reply enters the NEXT request's context!
  let anchorSeq = 0;
  let anchorTotalTokens = 0;
  let hasAnchor = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i];
    if (evt === undefined || evt.seq <= anchorFloorSeq) break;
    // An old usage anchor cannot account for a replaced system prefix, provider or tool set.
    if (evt.type === "system.snapshot" || evt.type === "tools.declared" || evt.type === "session.model_changed") break;
    if (evt.type === "assistant.message" && !superseded.has(evt.turnId) && evt.body.output.usage !== undefined) {
      const u = evt.body.output.usage;
      const inputSum = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
      if (inputSum > 0) {
        anchorSeq = evt.seq;
        anchorTotalTokens = inputSum + u.outputTokens;
        hasAnchor = true;
        break;
      }
    }
  }

  // 2. Compute 6 category buckets across the active model-visible request.
  const buckets = {
    systemPrompt: { tokens: 0, chars: 0, imageCount: 0 },
    rulesAndEnv: { tokens: 0, chars: 0, imageCount: 0 },
    toolDefinitions: { tokens: 0, chars: 0, imageCount: 0 },
    conversation: { tokens: 0, chars: 0, imageCount: 0 },
    toolOutputs: { tokens: 0, chars: 0, imageCount: 0 },
    attachments: { tokens: 0, chars: 0, imageCount: 0 },
  };

  let tailEstimatedTokens = 0;
  let userImageTokens = 0;
  for (const evt of events) {
    if (evt.seq <= boundarySeq) continue;
    const isTail = hasAnchor && evt.seq > anchorSeq;
    if (evt.type === "user.message") {
      if (superseded.has(evt.turnId)) continue;
      const baseTok = estimateTextTokens(evt.body.text) + 4;
      buckets.conversation.chars += evt.body.text.length;
      buckets.conversation.tokens += baseTok;
      if (isTail) tailEstimatedTokens += baseTok;

      // Count user attachments (images, inline pastes, file notices) in `attachments` bucket and tail!
      if (evt.body.attachments !== undefined && evt.body.attachments.length > 0) {
        let attTok = 0;
        const formattedAll = formatUserTextWithAttachments(
          "",
          evt.body.attachments,
          resolveBlobPath,
          evt.body.missingResourceIds,
        );
        if (formattedAll !== "") {
          buckets.attachments.chars += formattedAll.length;
          attTok += estimateTextTokens(formattedAll);
        }
        for (const att of evt.body.attachments) {
          if (att.kind === "image" && !evt.body.missingResourceIds?.includes(att.resourceId)) {
            buckets.attachments.imageCount += 1;
            const cost = estimateImageTokens(att.width, att.height);
            attTok += cost;
            userImageTokens += cost;
          }
        }
        buckets.attachments.tokens += attTok;
        if (isTail) tailEstimatedTokens += attTok;
      }
    } else if (evt.type === "plan.adopted") {
      if (evt.turnId !== null && superseded.has(evt.turnId)) continue;
      const planText = formatSystemReminder(
        "plan-approved",
        `Approved implementation plan ("${evt.body.title}"):\n\n${evt.body.markdown}`,
      );
      const t = estimateTextTokens(planText) + 4;
      buckets.rulesAndEnv.chars += planText.length;
      buckets.rulesAndEnv.tokens += t;
      if (isTail) tailEstimatedTokens += t;
    } else if (evt.type === "context.message") {
      if (evt.turnId !== null && superseded.has(evt.turnId)) continue;
      const formatted = formatSystemReminder(evt.body.source, evt.body.text);
      const t = estimateTextTokens(formatted) + 4;
      if (isAttachmentContextSource(evt.body.source)) {
        buckets.attachments.chars += formatted.length;
        buckets.attachments.tokens += t;
      } else {
        // System-injected context (`project-rules`, `permission-mode`, `plan-approved`, `workspace-changes`,
        // `skills-catalog`, `memory-index`, `mcp-catalog`, `repeat-tool-reminder`, `hook:*`, etc.) belongs in `rulesAndEnv`.
        buckets.rulesAndEnv.chars += formatted.length;
        buckets.rulesAndEnv.tokens += t;
      }
      if (isTail) tailEstimatedTokens += t;
    } else if (evt.type === "assistant.message") {
      if (superseded.has(evt.turnId)) continue;
      let t = 4;
      for (const block of evt.body.output.blocks) {
        if (block.type === "text") {
          buckets.conversation.chars += block.text.length;
          t += estimateTextTokens(block.text) + 4;
        } else if (block.type === "thinking") {
          buckets.conversation.chars += block.text.length;
          t += estimateTextTokens(block.text) + 4;
        } else if (block.type === "toolCall" && evt.body.output.outcome === "completed") {
          const s = JSON.stringify(block.arguments);
          buckets.conversation.chars += block.name.length + s.length;
          t += estimateTextTokens(block.name) + estimateTextTokens(s) + 4;
        }
      }
      buckets.conversation.tokens += t;
      if (isTail) tailEstimatedTokens += t;
    } else if (evt.type === "executor.message") {
      if (superseded.has(evt.turnId)) continue;
      if (evt.body.text.trim() === "") continue;
      const label = evt.body.executor.name ?? `${evt.body.executor.kind}:${evt.body.executor.id}`;
      const formatted = `[Historical assistant reply via ${label}]:\n${evt.body.text}`;
      buckets.conversation.chars += formatted.length;
      const t = estimateTextTokens(formatted) + 8;
      buckets.conversation.tokens += t;
      if (isTail) tailEstimatedTokens += t;
    } else if (evt.type === "tool.result") {
      if (superseded.has(evt.turnId)) continue;
      let t = 4 + estimateTextTokens(evt.body.toolName);
      for (const part of modelToolContent(evt.body)) {
        if (part.type === "text") {
          buckets.toolOutputs.chars += part.text.length;
          t += estimateTextTokens(part.text) + 4;
        } else {
          const imgTok = estimateImagePartTokens(part);
          buckets.attachments.imageCount += 1;
          buckets.attachments.tokens += imgTok;
          if (isTail) tailEstimatedTokens += imgTok;
        }
      }
      buckets.toolOutputs.tokens += t;
      if (isTail) tailEstimatedTokens += t;
    } else if (evt.type === "compaction.completed" && evt.body.status === "completed") {
      const filesText = [...evt.body.readFiles, ...evt.body.modifiedFiles].join("\n");
      const totalStr = `${evt.body.summary}\n${filesText}`;
      const t = estimateTextTokens(totalStr) + 16;
      buckets.conversation.chars += totalStr.length;
      buckets.conversation.tokens += t;
      if (isTail) tailEstimatedTokens += t;
    }
  }

  return {
    buckets,
    anchorFloorSeq,
    superseded,
    userImageTokens,
    anchoredTokens: hasAnchor ? anchorTotalTokens + tailEstimatedTokens : undefined,
  };
}

/** Builds the complete dual-metric `ContextInspection` (authoritative total + 6 buckets + live preview). */
export function inspectSessionContext(input: InspectContextInput): ContextInspection {
  const {
    events: rawEvents,
    contextWindow,
    currentSystemPrompt,
    currentSystemRevision,
    currentTools,
    resolveBlobPath,
    ruleBaseRoot,
  } = input;
  const events = projectActiveEvents(rawEvents);
  const lockedSnapshot = latestSystemSnapshot(events);
  const effectiveSystem = lockedSnapshot?.content ?? currentSystemPrompt;
  const effectiveTools = lastDeclaredTools(events) ?? currentTools;
  const projected = historyProjection(
    events,
    undefined,
    resolveBlobPath === undefined ? undefined : { resolveBlobPath },
  );
  const { messages } = projected;
  const { buckets, anchorFloorSeq, superseded, userImageTokens, anchoredTokens } = measureEvents(
    events,
    resolveBlobPath,
  );

  buckets.systemPrompt.chars = effectiveSystem.length;
  buckets.systemPrompt.tokens = estimateTextTokens(effectiveSystem) + 4;

  if (effectiveTools.length > 0) {
    const toolsJson = JSON.stringify(effectiveTools);
    buckets.toolDefinitions.chars = toolsJson.length;
    buckets.toolDefinitions.tokens = estimateTextTokens(toolsJson) + effectiveTools.length * 8;
  }

  const estimatedTotal =
    buckets.systemPrompt.tokens +
    buckets.rulesAndEnv.tokens +
    buckets.toolDefinitions.tokens +
    buckets.conversation.tokens +
    buckets.toolOutputs.tokens +
    buckets.attachments.tokens;

  const totalTokens =
    anchoredTokens ??
    estimateProjectedInput({ system: effectiveSystem, tools: effectiveTools, ...projected }, input.nativeTimeline) +
      userImageTokens;
  const safeWindow = Math.max(1, contextWindow);
  const ratio = Math.min(1, totalTokens / safeWindow);

  const bucketTotal = Math.max(1, estimatedTotal);
  const bucketKeys = [
    "systemPrompt",
    "rulesAndEnv",
    "toolDefinitions",
    "conversation",
    "toolOutputs",
    "attachments",
  ] as const;
  const calibrated = calibrateBucketTokens(
    bucketKeys.map((k) => buckets[k].tokens),
    totalTokens,
  );
  const toBreakdown = (index: number): ContextBucketBreakdown => {
    const key = bucketKeys[index] ?? "conversation";
    const b = buckets[key];
    return {
      tokens: calibrated[index] ?? b.tokens,
      chars: b.chars,
      imageCount: b.imageCount,
      ratio: b.tokens / bucketTotal,
    };
  };

  const promptOutdated =
    lockedSnapshot !== undefined && currentSystemRevision !== null && lockedSnapshot.revision !== currentSystemRevision;

  const usage: ContextUsageSummary = {
    totalTokens,
    contextWindow,
    ratio,
    anchored: anchoredTokens !== undefined,
    promptOutdated,
    buckets: {
      systemPrompt: toBreakdown(0),
      rulesAndEnv: toBreakdown(1),
      toolDefinitions: toBreakdown(2),
      conversation: toBreakdown(3),
      toolOutputs: toBreakdown(4),
      attachments: toBreakdown(5),
    },
  };

  const previewMessages = messages.slice(-40).map((msg) => {
    const tokens = estimateMessageTokens(msg);
    if (msg.role === "user") {
      return {
        role: "user" as const,
        preview: msg.text.length > 600 ? `${msg.text.slice(0, 600)}…` : msg.text,
        estimatedTokens: tokens,
      };
    }
    if (msg.role === "assistant") {
      const parts: string[] = [];
      for (const b of msg.output.blocks) {
        if (b.type === "text" && b.text.trim() !== "") parts.push(b.text.slice(0, 400));
        else if (b.type === "toolCall") parts.push(`[toolCall: ${b.name}]`);
      }
      const joined = parts.join("\n");
      return {
        role: "assistant" as const,
        preview: joined.length > 600 ? `${joined.slice(0, 600)}…` : joined,
        estimatedTokens: tokens,
      };
    }
    const textPart = msg.content
      .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    const prefix = `[${msg.toolName}${msg.isError ? " ERROR" : ""}] `;
    const snippet = textPart.length > 400 ? `${textPart.slice(0, 400)}…` : textPart;
    return {
      role: "toolResult" as const,
      preview: prefix + snippet,
      estimatedTokens: tokens,
    };
  });

  let lastCacheBreak: ContextInspection["lastCacheBreak"];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i];
    if (evt === undefined || evt.seq <= anchorFloorSeq) break;
    if (evt.type === "assistant.message" && !superseded.has(evt.turnId) && evt.body.cacheBreak !== undefined) {
      lastCacheBreak = evt.body.cacheBreak;
      break;
    }
  }

  return {
    usage,
    lockedPromptRevision: lockedSnapshot?.revision ?? null,
    currentPromptRevision: currentSystemRevision,
    loadedRuleFiles: extractLoadedRulePaths(events, ruleBaseRoot),
    systemPromptPreview: effectiveSystem.length > 8000 ? `${effectiveSystem.slice(0, 8000)}…` : effectiveSystem,
    toolCount: effectiveTools.length,
    messageCount: messages.length,
    messagesPreview: previewMessages,
    ...(lastCacheBreak === undefined ? {} : { lastCacheBreak }),
  };
}
