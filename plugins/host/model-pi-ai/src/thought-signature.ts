// OpenAI-compatible gateway Gemini `extra_content.google.thought_signature` preservation (F-P1-16).
// Captures inbound signatures from SSE / JSON `tool_calls` chunks and re-injects them on outbound replayed
// `assistant.tool_calls` without patching `node_modules/@earendil-works/pi-ai`.

import type { Message as PiMessage } from "@earendil-works/pi-ai";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readThoughtSignature(toolCall: Record<string, unknown>): string | undefined {
  const extra = toolCall.extra_content;
  if (isRecord(extra)) {
    const google = extra.google;
    if (isRecord(google) && typeof google.thought_signature === "string" && google.thought_signature.length > 0) {
      return google.thought_signature;
    }
  }
  if (typeof toolCall.thought_signature === "string" && toolCall.thought_signature.length > 0) {
    return toolCall.thought_signature;
  }
  return undefined;
}

/** Collects `toolCallId -> thoughtSignature` from all replayed assistant messages in a `PiContext`. */
export function collectOutboundThoughtSignatures(messages: readonly PiMessage[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    for (const block of msg.content) {
      if (block.type === "toolCall" && typeof block.thoughtSignature === "string" && block.thoughtSignature !== "") {
        map.set(block.id, block.thoughtSignature);
      }
    }
  }
  return map;
}

/**
 * Re-injects `extra_content.google.thought_signature` onto outbound OpenAI Chat Completions `assistant.tool_calls`
 * entries when missing. Returns a serialized JSON string only if modified, else `undefined`.
 */
export function injectOpenAiThoughtSignaturesJson(
  rawBody: string,
  signatures: ReadonlyMap<string, string>,
): string | undefined {
  if (signatures.size === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.messages)) return undefined;
  let modified = false;
  for (const msg of parsed.messages) {
    if (!isRecord(msg) || msg.role !== "assistant" || !Array.isArray(msg.tool_calls)) continue;
    for (const tc of msg.tool_calls) {
      if (!isRecord(tc) || typeof tc.id !== "string") continue;
      const sig = signatures.get(tc.id);
      if (sig === undefined) continue;
      if (readThoughtSignature(tc) !== undefined) continue;
      const existingExtra = isRecord(tc.extra_content) ? tc.extra_content : {};
      const existingGoogle = isRecord(existingExtra.google) ? existingExtra.google : {};
      tc.extra_content = {
        ...existingExtra,
        google: {
          ...existingGoogle,
          thought_signature: sig,
        },
      };
      modified = true;
    }
  }
  return modified ? JSON.stringify(parsed) : undefined;
}

export interface OpenAiThoughtSignatureTap {
  /** Wraps an HTTP Response so SSE/JSON bytes stream untouched while capturing any Gemini `thought_signature`. */
  tapResponse(response: Response): Response;
  /** Resolves a captured signature by tool call ID or zero-based tool call ordinal. */
  resolve(toolCallId: string, ordinal: number): string | undefined;
}

/** Creates a per-stream observer capturing `extra_content.google.thought_signature` from OpenAI-compat responses. */
export function createOpenAiThoughtSignatureTap(): OpenAiThoughtSignatureTap {
  const byId = new Map<string, string>();
  const byIndex = new Map<number, string>();
  const idByIndex = new Map<number, string>();

  const inspectChunkJson = (jsonText: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      return;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.choices)) return;
    for (const choice of parsed.choices) {
      if (!isRecord(choice)) continue;
      const container = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : undefined;
      if (container === undefined || !Array.isArray(container.tool_calls)) continue;
      container.tool_calls.forEach((entry, arrayIdx) => {
        if (!isRecord(entry)) return;
        const idx = typeof entry.index === "number" && Number.isInteger(entry.index) ? entry.index : arrayIdx;
        if (typeof entry.id === "string" && entry.id.length > 0) {
          idByIndex.set(idx, entry.id);
          const pendingSig = byIndex.get(idx);
          if (pendingSig !== undefined && !byId.has(entry.id)) {
            byId.set(entry.id, pendingSig);
          }
        }
        const sig = readThoughtSignature(entry);
        if (sig !== undefined) {
          byIndex.set(idx, sig);
          const knownId = typeof entry.id === "string" && entry.id.length > 0 ? entry.id : idByIndex.get(idx);
          if (knownId !== undefined) {
            byId.set(knownId, sig);
          }
        }
      });
    }
  };

  const inspectSseLines = (state: { buf: string }, chunkText: string, flush = false): void => {
    state.buf += chunkText;
    const lines = state.buf.split(/\r?\n/);
    state.buf = flush ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "" || payload === "[DONE]") continue;
      if (!payload.includes("thought_signature")) continue;
      inspectChunkJson(payload);
    }
  };

  return {
    tapResponse(response: Response): Response {
      if (!response.ok || response.body === null) return response;
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      const isSse = contentType.includes("text/event-stream");
      const isJson = contentType.includes("application/json");
      if (!isSse && !isJson) return response;

      const decoder = new TextDecoder();
      const sseState = { buf: "" };
      let jsonChunks = "";
      const transform = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          controller.enqueue(chunk);
          const text = decoder.decode(chunk, { stream: true });
          if (isSse) {
            inspectSseLines(sseState, text, false);
          } else {
            jsonChunks += text;
          }
        },
        flush() {
          const tail = decoder.decode();
          if (isSse) {
            inspectSseLines(sseState, tail, true);
          } else {
            jsonChunks += tail;
            if (jsonChunks.includes("thought_signature")) {
              inspectChunkJson(jsonChunks);
            }
          }
        },
      });
      const tappedBody = response.body.pipeThrough(transform);
      return new Response(tappedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    },

    resolve(toolCallId: string, ordinal: number): string | undefined {
      return byId.get(toolCallId) ?? byIndex.get(ordinal);
    },
  };
}
