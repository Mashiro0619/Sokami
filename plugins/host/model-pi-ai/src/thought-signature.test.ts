import assert from "node:assert/strict";
import { test } from "node:test";
import type { AdapterCall } from "@sokami/host-models";
import type { AssistantOutput, ModelStreamEvent } from "@sokami/host-models/protocol";
import { createAdapter } from "./adapter.ts";
import { createOpenAiThoughtSignatureTap, injectOpenAiThoughtSignaturesJson } from "./thought-signature.ts";

function makeSseResponse(chunks: readonly object[]): Response {
  const payload = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

test("F-P1-16: openai-completions preserves Gemini extra_content.google.thought_signature across tool turns", async () => {
  const capturedBodies: string[] = [];
  let callNum = 0;

  const fakeFetch: typeof globalThis.fetch = async (_input, init) => {
    callNum += 1;
    if (typeof init?.body === "string") {
      capturedBodies.push(init.body);
    }
    if (callNum === 1) {
      return makeSseResponse([
        {
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "google/gemini-3-pro",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_gem_1",
                    type: "function",
                    function: { name: "read", arguments: '{"path":"a.ts"}' },
                    extra_content: {
                      google: {
                        thought_signature: "sig_gemini_opaque_abc123",
                      },
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "google/gemini-3-pro",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        },
      ]);
    }
    return makeSseResponse([
      {
        id: "chatcmpl-2",
        object: "chat.completion.chunk",
        created: 1700000001,
        model: "google/gemini-3-pro",
        choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }],
      },
      {
        id: "chatcmpl-2",
        object: "chat.completion.chunk",
        created: 1700000001,
        model: "google/gemini-3-pro",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      },
    ]);
  };

  const adapter = createAdapter({
    fetch: fakeFetch,
    logger: { warn: () => {}, debug: () => {}, info: () => {}, error: () => {} } as never,
  });

  const baseEndpoint = {
    providerId: "mpr_test00000000000000000000" as never,
    protocol: "openai-completions" as const,
    baseUrl: "https://gateway.example.test/v1",
    apiKey: "test-key",
    headers: {},
    compat: null,
  };
  const baseModel = {
    modelId: "google/gemini-3-pro",
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    input: ["text" as const],
    reasoningLevels: ["medium" as const],
  };

  const call1: AdapterCall = {
    endpoint: baseEndpoint,
    model: baseModel,
    request: {
      system: "You are helpful.",
      messages: [{ role: "user", text: "Read a.ts" }],
      tools: [{ name: "read", description: "read file", parameters: { type: "object" } }],
      reasoning: "medium",
    },
  };

  let firstOutput: AssistantOutput | undefined;
  for await (const ev of adapter.stream(call1, new AbortController().signal)) {
    if ((ev as ModelStreamEvent).type === "end") {
      firstOutput = (ev as Extract<ModelStreamEvent, { type: "end" }>).output;
    }
  }
  assert.ok(firstOutput !== undefined);
  assert.equal(firstOutput.outcome, "completed");
  const replayBlocks = (firstOutput.replay?.data as { blocks?: Array<{ thoughtSignature?: string }> })?.blocks;
  assert.equal(
    replayBlocks?.[0]?.thoughtSignature,
    "sig_gemini_opaque_abc123",
    "inbound extra_content.google.thought_signature must be stored in replay.data.blocks",
  );

  // Turn 2: replay firstOutput + toolResult and assert outbound JSON carries extra_content.google.thought_signature
  const call2: AdapterCall = {
    endpoint: baseEndpoint,
    model: baseModel,
    request: {
      system: "You are helpful.",
      messages: [
        { role: "user", text: "Read a.ts" },
        {
          role: "assistant",
          output: firstOutput,
          source: { providerId: baseEndpoint.providerId, modelId: baseModel.modelId },
        },
        {
          role: "toolResult",
          toolCallId: "call_gem_1",
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "file contents" }],
        },
      ],
      tools: [{ name: "read", description: "read file", parameters: { type: "object" } }],
      reasoning: "medium",
    },
  };

  for await (const _ev of adapter.stream(call2, new AbortController().signal)) {
    // consume stream
  }

  assert.equal(capturedBodies.length, 2);
  const secondReq = JSON.parse(capturedBodies[1] ?? "{}") as {
    messages?: Array<{
      role?: string;
      tool_calls?: Array<{ id?: string; extra_content?: { google?: { thought_signature?: string } } }>;
    }>;
  };
  const assistantMsg = secondReq.messages?.find((m) => m.role === "assistant");
  assert.equal(
    assistantMsg?.tool_calls?.[0]?.extra_content?.google?.thought_signature,
    "sig_gemini_opaque_abc123",
    "outbound assistant.tool_calls must preserve extra_content.google.thought_signature",
  );
});

test("F-P1-16: thought-signature helper handles split SSE chunks and idempotent JSON injection", async () => {
  const tap = createOpenAiThoughtSignatureTap();
  const res = tap.tapResponse(
    makeSseResponse([
      {
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_split" }] } }],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, extra_content: { google: { thought_signature: "sig_late_chunk" } } }],
            },
          },
        ],
      },
    ]),
  );
  await res.text();
  assert.equal(tap.resolve("call_split", 0), "sig_late_chunk");

  const sigs = new Map([["call_split", "sig_late_chunk"]]);
  const injected = injectOpenAiThoughtSignaturesJson(
    JSON.stringify({ messages: [{ role: "assistant", tool_calls: [{ id: "call_split", type: "function" }] }] }),
    sigs,
  );
  assert.ok(injected !== undefined);
  assert.equal(injectOpenAiThoughtSignaturesJson(injected, sigs), undefined, "already-tagged payload is untouched");
});
