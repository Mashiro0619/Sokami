// Hand-written minimal streams for tests: one piece of text and a normal end, in each protocol's SSE frames.
// Just enough for pi-ai to get through one request; this is not a recording of a real service.

import type { ModelProtocol } from "@sokami/host-models/protocol";

type Frame = string | { event: string; data: Record<string, unknown> };

function sse(frames: readonly Frame[]): string {
  return frames
    .map((frame) =>
      typeof frame === "string"
        ? `data: ${frame}\n\n`
        : `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`,
    )
    .join("");
}

function anthropic(data: Record<string, unknown>): Frame {
  return { event: String(data.type), data };
}

const RESPONSES_ITEM = {
  type: "message",
  id: "msg_reply",
  role: "assistant",
  content: [{ type: "output_text", text: "hello", annotations: [] }],
};

/** The text every fixture answers with. */
export const FIXTURE_TEXT = "hello";

/** The body of a streaming response that says `hello` and ends normally, per protocol. */
export const SSE_FIXTURES: Record<ModelProtocol, string> = {
  "openai-completions": sse([
    JSON.stringify({ choices: [{ delta: { role: "assistant", content: "" }, index: 0, finish_reason: null }] }),
    JSON.stringify({ choices: [{ delta: { content: "hello" }, index: 0, finish_reason: null }] }),
    JSON.stringify({
      choices: [{ delta: {}, index: 0, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    }),
    "[DONE]",
  ]),
  "openai-responses": sse([
    JSON.stringify({ type: "response.created", response: { id: "resp_1" } }),
    JSON.stringify({ type: "response.output_item.added", output_index: 0, item: RESPONSES_ITEM }),
    JSON.stringify({ type: "response.output_item.done", output_index: 0, item: RESPONSES_ITEM }),
    JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [RESPONSES_ITEM],
        usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
      },
    }),
  ]),
  "anthropic-messages": sse([
    anthropic({
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    }),
    anthropic({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    anthropic({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }),
    anthropic({ type: "content_block_stop", index: 0 }),
    anthropic({
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    anthropic({ type: "message_stop" }),
  ]),
  "google-generative-ai": sse([
    JSON.stringify({
      candidates: [
        {
          content: { role: "model", parts: [{ text: "hello" }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
      responseId: "resp_gem_1",
    }),
  ]),
};

/** A streaming response carrying the protocol's fixture. */
export function fixtureResponse(protocol: ModelProtocol): Response {
  return new Response(SSE_FIXTURES[protocol], {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}
