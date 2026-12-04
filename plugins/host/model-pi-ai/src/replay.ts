// `replay`: the protocol-native state this adapter saves with an assistant output and reads back later.

import { createHash } from "node:crypto";
import type { AssistantMessage as PiAssistantMessage } from "@earendil-works/pi-ai";
import type { JsonValue } from "@sokami/contracts";
import type {
  AssistantBlock,
  AssistantOutput,
  ModelMessage,
  ModelProtocol,
  ModelToolDefinition,
} from "@sokami/host-models/protocol";
import { z } from "zod";

/** Written into `replay.adapter`. It does not change when the plugin is renamed. */
export const ADAPTER_ID = "model-pi-ai";

/** The format version this adapter writes and reads. */
export const REPLAY_VERSION = 1;

const replayBlock = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), signature: z.string().exactOptional() }),
  z.strictObject({
    type: z.literal("thinking"),
    signature: z.string().exactOptional(),
    redacted: z.literal(true).exactOptional(),
  }),
  z.strictObject({
    type: z.literal("toolCall"),
    thoughtSignature: z.string().exactOptional(),
    namespace: z.string().exactOptional(),
  }),
]);

const replayData = z.strictObject({
  protocol: z.enum(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]),
  baseUrl: z.string(),
  responseId: z.string().exactOptional(),
  prefix: z.string().exactOptional(),
  blocks: z.array(replayBlock),
});

/** One block's native details; the text is in the output's own block. */
export type ReplayBlock = z.output<typeof replayBlock>;

/** `replay.data`, version 1. */
export type ReplayData = z.output<typeof replayData>;

/** Why a `replay` could not be read. */
export type ReplayProblem = "version" | "invalid" | "mismatch";

/** What reading an output's `replay` gives. `none`: there is nothing of this adapter's to read. */
export type ReplayRead =
  | { type: "ok"; data: ReplayData }
  | { type: "none" }
  | { type: "unreadable"; reason: ReplayProblem };

function hashBase64(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

/**
 * The fingerprint of what a request carries before an assistant message: SHA-256 over
 * `JSON.stringify([system, ...earlier messages])`, including user images, assistant tool calls
 * and tool results so Anthropic thinking signatures stay bound to the exact conversation prefix.
 * Note: dynamic tool declarations (`tools`) are intentionally excluded so mid-turn deferred tool loading
 * (e.g. `mcp_load_tools`) never strips signed `thinking` blocks from open `tool_use` chains (HTTP 400).
 */
export function prefixFingerprint(
  system: string,
  earlier: readonly ModelMessage[],
  _tools?: readonly ModelToolDefinition[],
): string {
  const parts: unknown[] = [system];
  for (const message of earlier) {
    if (message.role === "user") {
      if (message.images !== undefined && message.images.length > 0) {
        parts.push(["user", message.text, message.images.map((img) => [img.mimeType, hashBase64(img.data)])]);
      } else {
        parts.push(["user", message.text]);
      }
    } else if (message.role === "assistant") {
      parts.push([
        "assistant",
        message.output.blocks.map((block) =>
          block.type === "toolCall"
            ? ["toolCall", block.id, block.name, block.arguments, block.argumentsError ?? null]
            : block.type === "thinking"
              ? ["thinking", block.text, block.redacted === true]
              : [block.type, block.text],
        ),
      ]);
    } else {
      parts.push([
        "toolResult",
        message.toolCallId,
        message.toolName,
        message.isError,
        message.content.map((part) =>
          part.type === "text" ? ["text", part.text] : ["image", part.mimeType, hashBase64(part.data)],
        ),
      ]);
    }
  }
  return createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex");
}

/** Reads and checks an output's `replay` against its blocks. Saved data: validated once, here. */
export function readReplay(output: AssistantOutput): ReplayRead {
  const replay = output.replay;
  if (replay === undefined || replay.adapter !== ADAPTER_ID) return { type: "none" };
  if (replay.version !== REPLAY_VERSION) return { type: "unreadable", reason: "version" };
  const parsed = replayData.safeParse(replay.data);
  if (!parsed.success) return { type: "unreadable", reason: "invalid" };
  const blocks = parsed.data.blocks;
  if (
    blocks.length !== output.blocks.length ||
    blocks.some((block, index) => block.type !== output.blocks[index]?.type)
  ) {
    return { type: "unreadable", reason: "mismatch" };
  }
  return { type: "ok", data: parsed.data };
}

export interface ReplayContext {
  protocol: ModelProtocol;
  baseUrl: string;
  /** Only for `anthropic-messages`: the fingerprint of the request that produced the output. */
  prefix: string | undefined;
}

/**
 * Builds the `replay` of a finished output. `native` are pi-ai's final blocks at the positions of `blocks`;
 * they carry the signatures.
 */
export function writeReplay(
  blocks: readonly AssistantBlock[],
  native: readonly (PiAssistantMessage["content"][number] | undefined)[],
  responseId: string | undefined,
  context: ReplayContext,
): NonNullable<AssistantOutput["replay"]> {
  const entries = blocks.map((block, index): ReplayBlock => {
    const source = native[index];
    if (block.type === "text") {
      const signature = source?.type === "text" ? source.textSignature : undefined;
      return signature === undefined ? { type: "text" } : { type: "text", signature };
    }
    if (block.type === "toolCall") {
      const entry: ReplayBlock = { type: "toolCall" };
      if (source?.type === "toolCall") {
        if (source.thoughtSignature !== undefined) entry.thoughtSignature = source.thoughtSignature;
        if (source.namespace !== undefined) entry.namespace = source.namespace;
      }
      return entry;
    }
    const signature = source?.type === "thinking" ? source.thinkingSignature : undefined;
    const entry: ReplayBlock = signature === undefined ? { type: "thinking" } : { type: "thinking", signature };
    if (block.redacted === true) entry.redacted = true;
    return entry;
  });
  // Strings and literals only: the data is JSON as it stands.
  const data: { [key: string]: JsonValue } = {
    protocol: context.protocol,
    baseUrl: context.baseUrl,
    blocks: entries.map((entry) => ({ ...entry })),
  };
  if (responseId !== undefined) data.responseId = responseId;
  if (context.prefix !== undefined) data.prefix = context.prefix;
  return { adapter: ADAPTER_ID, version: REPLAY_VERSION, data };
}
