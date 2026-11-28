// Builds the model request of a step from the session's events: strict tool-batch message ordering,
// safe non-completed toolCall stripping, image fallback placeholders, and @session mention extraction.

import { isId, type ResourceId, type SessionId, type StepId, type TurnId } from "@sokami/contracts";
import type {
  AssistantOutput,
  ModelImagePart,
  ModelMessage,
  ModelRequest,
  ModelToolDefinition,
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
): { content: string; revision: string; source: "initial" | "refresh" } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i];
    if (evt?.type === "system.snapshot") return evt.body;
  }
  return undefined;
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
 * 3. Image-only user messages on text-only models receive a text placeholder instead of empty `""`.
 */
export function historyMessages(
  events: readonly SessionEvent[],
  retryOf?: TurnId,
  hydration?: HistoryHydration,
): ModelMessage[] {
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
  }

  type DeferredAction = { kind: "message"; msg: ModelMessage } | { kind: "clear_and_plan"; msg: ModelMessage };
  let pendingCallIds = new Set<string>();
  const activeCallIds = new Set<string>();
  const deferred: DeferredAction[] = [];

  const flushDeferred = (): void => {
    if (deferred.length === 0) return;
    for (const action of deferred) {
      if (action.kind === "clear_and_plan") {
        messages.length = 0;
        activeCallIds.clear();
        pendingCallIds.clear();
      }
      messages.push(action.msg);
    }
    deferred.length = 0;
  };

  for (const event of activeEvents) {
    if (event.seq < minSeq) continue;

    if (event.type === "plan.adopted") {
      if (event.turnId !== null && superseded.has(event.turnId)) continue;
      const planMsg: ModelMessage = {
        role: "user",
        text: formatSystemReminder(
          "plan-approved",
          `Approved implementation plan ("${event.body.title}"):\n\n${event.body.markdown}`,
        ),
      };
      if (pendingCallIds.size > 0) {
        deferred.push({ kind: event.body.clearContext ? "clear_and_plan" : "message", msg: planMsg });
      } else {
        if (event.body.clearContext) {
          messages.length = 0;
          activeCallIds.clear();
        }
        messages.push(planMsg);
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
        deferred.push({ kind: "message", msg });
      } else {
        messages.push(msg);
      }
    } else if (event.type === "context.message") {
      if (event.turnId !== null && superseded.has(event.turnId)) continue;
      const msg: ModelMessage = {
        role: "user",
        text: formatSystemReminder(event.body.source, event.body.text),
      };
      if (pendingCallIds.size > 0) {
        deferred.push({ kind: "message", msg });
      } else {
        messages.push(msg);
      }
    } else if (event.type === "assistant.message") {
      if (superseded.has(event.turnId)) continue;
      flushDeferred();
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
  return messages;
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

/** The request a `step.started` body stands for, given the messages, optional tools and optional locked system prompt. */
export function stepRequest(
  step: StepSnapshot,
  messages: ModelMessage[],
  tools?: readonly ModelToolDefinition[],
  lockedSystemPrompt?: string,
): ModelRequest {
  return {
    modelId: step.model.id,
    protocol: step.provider.protocol,
    system:
      lockedSystemPrompt ??
      renderSystemPrompt(step.promptVersion, { date: step.date, os: step.os, project: step.project }),
    messages,
    ...(tools !== undefined && tools.length > 0 ? { tools: [...tools] } : {}),
    reasoning: step.reasoning,
    maxOutputTokens: step.maxOutputTokens,
  };
}
