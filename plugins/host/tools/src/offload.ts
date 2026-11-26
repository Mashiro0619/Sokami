// Output truncation & offloading to `@sokami/host-resources` so huge tool outputs never blow up context or RPC frames.

import type { SessionId } from "@sokami/contracts";
import type { ModelContentPart } from "@sokami/host-models/protocol";
import type { ResourceService } from "@sokami/host-resources";
import { ToolLimits, type ToolResult } from "./protocol.ts";

export interface OffloadOptions {
  resources?: Pick<ResourceService, "createFromBuffer" | "getBlobPath">;
  sessionId: SessionId;
  toolName: string;
  callId: string;
  maxBytes?: number;
  maxLines?: number;
}

/** Slices the leading prefix of `text` fitting within `maxBytes` UTF-8 bytes without splitting surrogate pairs. */
function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text === "") return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return text.slice(0, end);
}

/** Slices the trailing suffix of `text` fitting within `maxBytes` UTF-8 bytes without splitting surrogate pairs. */
function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text === "") return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const chars = Array.from(text);
  let bytes = 0;
  let startIdx = chars.length;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i] ?? "";
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    startIdx = i;
  }
  return chars.slice(startIdx).join("");
}

/** Keeps balanced head + tail lines within UTF-8 byte and line caps without corrupting multi-byte text. */
export function truncateTextHeadTail(
  text: string,
  maxBytes: number,
  maxLines: number,
): { preview: string; truncated: boolean; totalBytes: number; totalLines: number } {
  const totalBytes = Buffer.byteLength(text, "utf8");
  const lines = text.split("\n");
  const totalLines = lines.length;
  if (totalBytes <= maxBytes && totalLines <= maxLines) {
    return { preview: text, truncated: false, totalBytes, totalLines };
  }

  const headLinesBudget = Math.max(10, Math.floor(maxLines * 0.6));
  const tailLinesBudget = Math.max(5, maxLines - headLinesBudget);
  const headBytesBudget = Math.max(256, Math.floor(maxBytes * 0.6));
  const tailBytesBudget = Math.max(128, maxBytes - headBytesBudget);

  const head: string[] = [];
  let headBytes = 0;
  for (let i = 0; i < Math.min(lines.length, headLinesBudget); i++) {
    const line = lines[i] ?? "";
    const lineBytes = Buffer.byteLength(line, "utf8");
    const cost = lineBytes + 1;
    if (head.length > 0 && headBytes + cost > headBytesBudget) break;
    if (lineBytes > headBytesBudget) {
      const clipped = `${sliceUtf8Prefix(line, Math.max(16, headBytesBudget - 3))}…`;
      head.push(clipped);
      headBytes += Buffer.byteLength(clipped, "utf8") + 1;
    } else {
      head.push(line);
      headBytes += cost;
    }
  }

  const tail: string[] = [];
  let tailBytes = 0;
  for (let i = lines.length - 1; i >= head.length && tail.length < tailLinesBudget; i--) {
    const line = lines[i] ?? "";
    const lineBytes = Buffer.byteLength(line, "utf8");
    const cost = lineBytes + 1;
    if (tail.length > 0 && tailBytes + cost > tailBytesBudget) break;
    if (lineBytes > tailBytesBudget) {
      const clipped = `…${sliceUtf8Suffix(line, Math.max(16, tailBytesBudget - 3))}`;
      tail.unshift(clipped);
      tailBytes += Buffer.byteLength(clipped, "utf8") + 1;
    } else {
      tail.unshift(line);
      tailBytes += cost;
    }
  }

  const omittedLines = Math.max(0, totalLines - head.length - tail.length);
  const divider = `\n... [${omittedLines} lines omitted] ...\n`;
  return {
    preview: `${head.join("\n")}${divider}${tail.join("\n")}`,
    truncated: true,
    totalBytes,
    totalLines,
  };
}

/**
 * Checks if a tool result's text content exceeds the inline budget. When it does, offloads the full output to
 * `ctx.resources` (if available) and returns a compact head/tail preview with the saved path and `resourceId`.
 */
export async function applyOutputBudget(result: ToolResult, options: OffloadOptions): Promise<ToolResult> {
  const maxBytes = options.maxBytes ?? ToolLimits.defaultMaxOutputBytes;
  const maxLines = options.maxLines ?? ToolLimits.defaultMaxOutputLines;

  const textParts = result.content.filter(
    (part): part is Extract<ModelContentPart, { type: "text" }> => part.type === "text",
  );
  const fullText = textParts.map((part) => part.text).join("\n");
  const { preview, truncated, totalBytes, totalLines } = truncateTextHeadTail(fullText, maxBytes, maxLines);
  if (!truncated) return result;

  const resourceIds = [...(result.resourceIds ?? [])];
  let note = `\n\n[Output truncated: ${totalBytes} bytes, ${totalLines} lines.]`;

  if (options.resources !== undefined) {
    try {
      const saved = await options.resources.createFromBuffer({
        data: Buffer.from(fullText, "utf8"),
        kind: "tool_output",
        mimeType: "text/plain; charset=utf-8",
        filename: `${options.toolName}-${options.callId}.txt`,
        sessionId: options.sessionId,
      });
      resourceIds.push(saved.id);
      const blobPath = options.resources.getBlobPath(saved.id);
      const pathHint = blobPath !== undefined ? ` (also at ${blobPath})` : "";
      note = `\n\n[Output truncated: ${totalBytes} bytes (${totalLines} lines). Full output saved as resourceId="${saved.id}"${pathHint}. Call read({ resourceId: "${saved.id}", offset, limit }) to inspect more.]`;
    } catch {
      // Keep truncated preview even if offloading fails.
    }
  }

  const nonTextParts = result.content.filter((part) => part.type !== "text");
  return {
    ...result,
    content: [{ type: "text", text: `${preview}${note}` }, ...nonTextParts],
    truncated: true,
    ...(resourceIds.length > 0 ? { resourceIds } : {}),
  };
}
