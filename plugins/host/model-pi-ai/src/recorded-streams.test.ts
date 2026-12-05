// Offline replay tests against redacted real-service SSE streams & model lists (`fixtures/recorded-streams.json`).
// Covers all four wire protocols (`openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`),
// including multi-turn `replay`, tool-call loops, length truncations (`incomplete.length`, `MAX_TOKENS`), gateway errors,
// small-chunk stream splitting, and nullable Google `/v1beta/models` payloads.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { newId } from "@sokami/contracts";
import type { AdapterCall } from "@sokami/host-models";
import {
  type AssistantOutput,
  ModelErrorCode,
  type ModelMessage,
  type ModelProtocol,
  type ModelStreamEvent,
  type ModelToolDefinition,
  type ReasoningLevel,
} from "@sokami/host-models/protocol";
import { createAdapter } from "./adapter.ts";
import { classifyError } from "./classify.ts";

interface HttpFixture {
  readonly source: string;
  readonly protocol: ModelProtocol;
  readonly modelId?: string;
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

interface RecordedFixtureBundle {
  readonly schemaVersion: number;
  readonly recordedDate: string;
  readonly streams: {
    readonly "openai-completions": Record<
      | "textWithReasoning"
      | "thinkingRound1"
      | "thinkingRound2Replay"
      | "toolCall"
      | "toolFollowup"
      | "truncated"
      | "error401"
      | "error404",
      HttpFixture
    >;
    readonly "openai-responses": Record<
      | "thinkingRound1"
      | "thinkingRound2Replay"
      | "toolCall"
      | "toolFollowup"
      | "truncatedMaxOutputTokens"
      | "truncatedIncompleteLength"
      | "error401"
      | "error404",
      HttpFixture
    >;
    readonly "anthropic-messages": Record<
      | "text"
      | "thinkingRound1"
      | "thinkingRound2Replay"
      | "toolCall"
      | "toolFollowup"
      | "truncated"
      | "error401"
      | "error404",
      HttpFixture
    >;
    readonly "google-generative-ai": Record<
      | "thinkingRound1"
      | "thinkingRound2Replay"
      | "thoughtTokens"
      | "toolCall"
      | "toolFollowup"
      | "truncated"
      | "error401"
      | "error404",
      HttpFixture
    >;
  };
  readonly modelLists: Record<"openai-completions" | "anthropic-messages" | "google-generative-ai", HttpFixture>;
}

const FIXTURE_RAW = readFileSync(new URL("./fixtures/recorded-streams.json", import.meta.url), "utf8");
const FIXTURES = JSON.parse(FIXTURE_RAW) as RecordedFixtureBundle;

const PROVIDER = newId("mpr");
const FAKE_KEY = "sk-fixture-0123456789";
const quiet = { warn: () => {} };

const WEATHER_TOOL: ModelToolDefinition = {
  name: "get_weather",
  description: "Returns the current weather for a city.",
  parameters: {
    type: "object",
    properties: { city: { type: "string", description: "City name" } },
    required: ["city"],
    additionalProperties: false,
  },
};

function baseUrlFor(protocol: ModelProtocol): string {
  if (protocol === "anthropic-messages") return "https://relay.example.test";
  if (protocol === "google-generative-ai") return "https://relay.example.test/v1beta";
  return "https://relay.example.test/v1";
}

function toResponse(fixture: HttpFixture, chunkBytes?: number): Response {
  const headers = { "content-type": fixture.contentType || "text/event-stream" };
  if (chunkBytes === undefined) {
    return new Response(fixture.body, { status: fixture.status, headers });
  }
  const encoded = new TextEncoder().encode(fixture.body);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < encoded.byteLength; offset += chunkBytes) {
        controller.enqueue(encoded.subarray(offset, offset + chunkBytes));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: fixture.status, headers });
}

interface ReplayRunResult {
  readonly output: AssistantOutput;
  readonly events: readonly ModelStreamEvent[];
  readonly requests: readonly { url: string; body: unknown }[];
}

async function replayFixture(
  fixture: HttpFixture,
  opts: {
    messages?: ModelMessage[];
    reasoning?: ReasoningLevel;
    maxOutputTokens?: number;
    tools?: ModelToolDefinition[];
    chunkBytes?: number;
  } = {},
): Promise<ReplayRunResult> {
  const requests: { url: string; body: unknown }[] = [];
  const adapter = createAdapter({
    logger: quiet,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, body });
      return toResponse(fixture, opts.chunkBytes);
    },
  });
  const call: AdapterCall = {
    endpoint: {
      providerId: PROVIDER,
      protocol: fixture.protocol,
      baseUrl: baseUrlFor(fixture.protocol),
      apiKey: FAKE_KEY,
      cacheRetention: "short",
      headers: {},
      compat: null,
    },
    model: {
      modelId: fixture.modelId ?? "deepseek-v4.1-flash",
      contextWindow: 128000,
      maxOutputTokens: opts.maxOutputTokens ?? 4096,
      reasoningLevels: ["minimal", "low", "medium", "high"],
      input: ["text"],
    },
    request: {
      system: "",
      messages: opts.messages ?? [{ role: "user", text: "Reply with OK." }],
      reasoning: opts.reasoning ?? "off",
      maxOutputTokens: opts.maxOutputTokens ?? 4096,
      ...(opts.tools ? { tools: opts.tools } : {}),
    },
  };
  const events: ModelStreamEvent[] = [];
  let output: AssistantOutput | undefined;
  for await (const event of adapter.stream(call, new AbortController().signal)) {
    events.push(event);
    if (event.type === "end") output = event.output;
  }
  assert.ok(output !== undefined, `missing end event for ${fixture.protocol}`);
  assert.equal(events.filter((e) => e.type === "end").length, 1);
  assert.equal(requests.length, 1, "adapter must perform exactly one HTTP call");
  return { output, events, requests };
}

test("recorded-streams fixture stays strictly redacted (no keys, raw signatures, or real hostnames)", () => {
  assert.equal(FIXTURES.schemaVersion, 1);
  assert.doesNotMatch(FIXTURE_RAW, /sk-[A-Za-z0-9]{16,}/);
  assert.doesNotMatch(FIXTURE_RAW, /AY89a1/);
  assert.doesNotMatch(FIXTURE_RAW, /20261205\d{6}/);
  assert.doesNotMatch(FIXTURE_RAW, /[A-Za-z0-9+/=_-]{80,}/);
});

test("openai-completions recorded streams: reasoning_content, 2-turn replay, tool loop, and truncation", async () => {
  const f = FIXTURES.streams["openai-completions"];

  // Chunked across 64-byte boundaries to stress SSE frame reassembly.
  const textRun = await replayFixture(f.textWithReasoning, { chunkBytes: 64 });
  assert.equal(textRun.output.outcome, "completed");
  assert.equal(textRun.output.rawFinishReason, "stop");
  assert.equal(textRun.output.blocks[0]?.type, "thinking");
  assert.deepEqual(textRun.output.blocks[1], { type: "text", text: "OK" });
  assert.deepEqual(textRun.output.usage, {
    inputTokens: 35,
    outputTokens: 12,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 10,
  });

  // Two-turn thinking replay carries `reasoning_content` back to the endpoint.
  const r1 = await replayFixture(f.thinkingRound1, { reasoning: "low" });
  assert.equal(r1.output.outcome, "completed");
  assert.ok(r1.output.replay !== undefined);
  const r2 = await replayFixture(f.thinkingRound2Replay, {
    messages: [
      { role: "user", text: "Remember the codeword KESTREL. Reply with OK only." },
      { role: "assistant", output: r1.output, source: { providerId: PROVIDER, modelId: "deepseek-v4.1-flash" } },
      { role: "user", text: "What was the codeword?" },
    ],
  });
  assert.equal(r2.output.outcome, "completed");
  assert.equal(r2.output.blocks.find((b) => b.type === "text")?.text, "KESTREL");
  const r2Body = r2.requests[0]?.body as { messages: { role: string; reasoning_content?: string }[] };
  const assistantMsg = r2Body.messages.find((m) => m.role === "assistant");
  assert.ok(assistantMsg?.reasoning_content && assistantMsg.reasoning_content.length > 0);

  // Tool call + tool result follow-up.
  const tc = await replayFixture(f.toolCall, { tools: [WEATHER_TOOL] });
  assert.equal(tc.output.outcome, "completed");
  assert.equal(tc.output.rawFinishReason, "tool_calls");
  const toolBlock = tc.output.blocks.find((b) => b.type === "toolCall");
  assert.ok(toolBlock?.type === "toolCall");
  assert.equal(toolBlock.name, "get_weather");
  assert.deepEqual(toolBlock.arguments, { city: "Tokyo" });

  const tf = await replayFixture(f.toolFollowup, {
    tools: [WEATHER_TOOL],
    messages: [
      { role: "user", text: "Call get_weather for Tokyo." },
      { role: "assistant", output: tc.output, source: { providerId: PROVIDER, modelId: "deepseek-v4.1-flash" } },
      {
        role: "toolResult",
        toolCallId: toolBlock.id,
        toolName: toolBlock.name,
        isError: false,
        content: [{ type: "text", text: '{"tempC":22,"condition":"sunny"}' }],
      },
    ],
  });
  assert.equal(tf.output.outcome, "completed");
  assert.match(tf.output.blocks.find((b) => b.type === "text")?.text ?? "", /22°C/);

  // Thinking-only length truncation.
  const trunc = await replayFixture(f.truncated, { maxOutputTokens: 16 });
  assert.equal(trunc.output.outcome, "truncated");
  assert.equal(trunc.output.rawFinishReason, "length");
  assert.equal(trunc.output.usage?.outputTokens, 16);
});

test("openai-responses recorded streams: reasoning_text, replay, tool loop with cacheRead, and both incomplete reasons", async () => {
  const f = FIXTURES.streams["openai-responses"];

  const r1 = await replayFixture(f.thinkingRound1, { reasoning: "low", chunkBytes: 64 });
  assert.equal(r1.output.outcome, "completed");
  assert.equal(r1.output.rawFinishReason, "completed");
  assert.equal(r1.output.blocks[0]?.type, "thinking");
  assert.deepEqual(r1.output.blocks[1], { type: "text", text: "OK" });
  assert.ok(r1.output.replay !== undefined);

  const r2 = await replayFixture(f.thinkingRound2Replay, {
    messages: [
      { role: "user", text: "Remember the codeword KESTREL. Reply with OK only." },
      { role: "assistant", output: r1.output, source: { providerId: PROVIDER, modelId: "deepseek-v4.1-flash" } },
      { role: "user", text: "What was the codeword?" },
    ],
  });
  assert.equal(r2.output.outcome, "completed");
  assert.equal(r2.output.blocks.find((b) => b.type === "text")?.text, "KESTREL");
  const r2Body = r2.requests[0]?.body as { input: { type?: string }[] };
  assert.ok(r2Body.input.some((item) => item.type === "reasoning"));

  // Tool call with composite `call_id|item_id` and cached follow-up (`cached_tokens: 256`).
  const tc = await replayFixture(f.toolCall, { tools: [WEATHER_TOOL] });
  const toolBlock = tc.output.blocks.find((b) => b.type === "toolCall");
  assert.ok(toolBlock?.type === "toolCall");
  assert.ok(toolBlock.id.includes("|"), "composite Responses toolCall id is preserved");
  assert.deepEqual(toolBlock.arguments, { city: "Tokyo" });

  const tf = await replayFixture(f.toolFollowup, {
    tools: [WEATHER_TOOL],
    messages: [
      { role: "user", text: "Call get_weather for Tokyo." },
      { role: "assistant", output: tc.output, source: { providerId: PROVIDER, modelId: "deepseek-v4.1-flash" } },
      {
        role: "toolResult",
        toolCallId: toolBlock.id,
        toolName: toolBlock.name,
        isError: false,
        content: [{ type: "text", text: '{"tempC":22,"condition":"sunny"}' }],
      },
    ],
  });
  assert.equal(tf.output.outcome, "completed");
  assert.equal(tf.output.usage?.cacheReadTokens, 256);
  assert.match(tf.output.blocks.find((b) => b.type === "text")?.text ?? "", /22°C/);

  // Standard `incomplete.max_output_tokens`.
  const truncStd = await replayFixture(f.truncatedMaxOutputTokens, { maxOutputTokens: 16 });
  assert.equal(truncStd.output.outcome, "truncated");
  assert.equal(truncStd.output.rawFinishReason, "incomplete.max_output_tokens");

  // Real gateway quirk: `incomplete_details.reason === "length"` (`incomplete.length`) maps to `truncated` with no replay.
  const truncQuirk = await replayFixture(f.truncatedIncompleteLength, {
    tools: [WEATHER_TOOL],
    maxOutputTokens: 64,
  });
  assert.equal(truncQuirk.output.outcome, "truncated");
  assert.equal(truncQuirk.output.rawFinishReason, "incomplete.length");
  assert.equal(truncQuirk.output.replay, undefined);
  assert.deepEqual(truncQuirk.output.usage, {
    inputTokens: 115,
    outputTokens: 64,
    cacheReadTokens: 384,
    cacheWriteTokens: 0,
    reasoningTokens: 63,
  });
});

test("anthropic-messages recorded streams: plain text, signed thinking replay, prefix stripping, tool cacheRead, and max_tokens", async () => {
  const f = FIXTURES.streams["anthropic-messages"];

  const plain = await replayFixture(f.text, { chunkBytes: 64 });
  assert.equal(plain.output.outcome, "completed");
  assert.equal(plain.output.rawFinishReason, "end_turn");
  assert.deepEqual(plain.output.blocks, [{ type: "text", text: "OK" }]);

  const r1 = await replayFixture(f.thinkingRound1, {
    reasoning: "low",
    messages: [{ role: "user", text: "Remember the codeword KESTREL. Reply with OK only." }],
  });
  assert.equal(r1.output.outcome, "completed");
  assert.equal(r1.output.blocks[0]?.type, "thinking");
  const r1Replay = r1.output.replay?.data as { prefix?: string; blocks: { type: string; signature?: string }[] };
  assert.ok(typeof r1Replay.prefix === "string" && r1Replay.prefix.length === 64);
  assert.ok(typeof r1Replay.blocks[0]?.signature === "string" && r1Replay.blocks[0].signature.length > 0);

  // Matching prefix replays signed `thinking` block verbatim.
  const r2Same = await replayFixture(f.thinkingRound2Replay, {
    messages: [
      { role: "user", text: "Remember the codeword KESTREL. Reply with OK only." },
      { role: "assistant", output: r1.output, source: { providerId: PROVIDER, modelId: "deepseek-v4.1-flash" } },
      { role: "user", text: "What was the codeword?" },
    ],
  });
  assert.equal(r2Same.output.blocks[0]?.type, "text");
  assert.equal(r2Same.output.blocks[0]?.text, "KESTREL");
  const sameBody = r2Same.requests[0]?.body as {
    messages: { role: string; content: { type: string; signature?: string }[] }[];
  };
  const sameAssistant = sameBody.messages.find((m) => m.role === "assistant");
  assert.ok(sameAssistant?.content.some((c) => c.type === "thinking" && c.signature === r1Replay.blocks[0]?.signature));

  // Mutated earlier message invalidates prefix fingerprint and strips thinking blocks.
  const r2Changed = await replayFixture(f.thinkingRound2Replay, {
    messages: [
      { role: "user", text: "Edited earlier prompt." },
      { role: "assistant", output: r1.output, source: { providerId: PROVIDER, modelId: "deepseek-v4.1-flash" } },
      { role: "user", text: "What was the codeword?" },
    ],
  });
  const changedBody = r2Changed.requests[0]?.body as { messages: { role: string; content: { type: string }[] }[] };
  const changedAssistant = changedBody.messages.find((m) => m.role === "assistant");
  assert.ok(!changedAssistant?.content.some((c) => c.type === "thinking"));

  // Tool call + follow-up with `cache_read_input_tokens: 256`.
  const tc = await replayFixture(f.toolCall, { tools: [WEATHER_TOOL] });
  assert.equal(tc.output.rawFinishReason, "tool_use");
  assert.equal(tc.output.usage?.cacheReadTokens, 256);
  const toolBlock = tc.output.blocks.find((b) => b.type === "toolCall");
  assert.ok(toolBlock?.type === "toolCall");

  const tf = await replayFixture(f.toolFollowup, {
    tools: [WEATHER_TOOL],
    messages: [
      { role: "user", text: "Call get_weather for Tokyo." },
      { role: "assistant", output: tc.output, source: { providerId: PROVIDER, modelId: "deepseek-v4.1-flash" } },
      {
        role: "toolResult",
        toolCallId: toolBlock.id,
        toolName: toolBlock.name,
        isError: false,
        content: [{ type: "text", text: '{"tempC":22,"condition":"sunny"}' }],
      },
    ],
  });
  assert.equal(tf.output.outcome, "completed");
  assert.equal(tf.output.usage?.cacheReadTokens, 256);
  assert.equal(tf.output.blocks[0]?.type, "text");
  assert.match(tf.output.blocks[0].text, /22°C/);

  const trunc = await replayFixture(f.truncated, { maxOutputTokens: 16 });
  assert.equal(trunc.output.outcome, "truncated");
  assert.equal(trunc.output.rawFinishReason, "max_tokens");
});

test("google-generative-ai recorded Vertex Gemini streams: thoughtSignature replay, thought tokens, toolCall signature, and MAX_TOKENS", async () => {
  const f = FIXTURES.streams["google-generative-ai"];

  const r1 = await replayFixture(f.thinkingRound1, { reasoning: "low", chunkBytes: 64 });
  assert.equal(r1.output.outcome, "completed");
  assert.equal(r1.output.rawFinishReason, "STOP");
  assert.deepEqual(r1.output.blocks, [{ type: "text", text: "OK" }]);
  const r1Replay = r1.output.replay?.data as { responseId?: string; blocks: { type: string; signature?: string }[] };
  assert.ok(typeof r1Replay.responseId === "string" && r1Replay.responseId.startsWith("gem_resp_redacted_"));
  assert.ok(typeof r1Replay.blocks[0]?.signature === "string" && r1Replay.blocks[0].signature.length > 0);

  const r2 = await replayFixture(f.thinkingRound2Replay, {
    reasoning: "low",
    messages: [
      { role: "user", text: "Remember codeword FALCON. Reply OK only." },
      { role: "assistant", output: r1.output, source: { providerId: PROVIDER, modelId: "gemini-4-hydrogen" } },
      { role: "user", text: "What was the codeword?" },
    ],
  });
  assert.equal(r2.output.outcome, "completed");
  assert.deepEqual(r2.output.blocks, [{ type: "text", text: "FALCON" }]);
  const r2Body = r2.requests[0]?.body as { contents: { role: string; parts: { thoughtSignature?: string }[] }[] };
  const modelTurn = r2Body.contents.find((c) => c.role === "model");
  assert.ok(modelTurn?.parts.some((p) => p.thoughtSignature === r1Replay.blocks[0]?.signature));

  // `thoughtsTokenCount` adds into `outputTokens` (5 + 120 = 125) while reporting `reasoningTokens: 120`.
  const thoughtRun = await replayFixture(f.thoughtTokens, { reasoning: "medium" });
  assert.deepEqual(thoughtRun.output.blocks, [{ type: "text", text: "1591" }]);
  assert.deepEqual(thoughtRun.output.usage, {
    inputTokens: 50,
    outputTokens: 125,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 120,
  });

  // Tool call preserves `thoughtSignature` in `replay` and replays it on the tool-result follow-up request.
  const tc = await replayFixture(f.toolCall, { reasoning: "low", tools: [WEATHER_TOOL] });
  const toolBlock = tc.output.blocks.find((b) => b.type === "toolCall");
  assert.ok(toolBlock?.type === "toolCall");
  assert.equal(toolBlock.name, "get_weather");
  assert.deepEqual(toolBlock.arguments, { city: "Osaka" });
  const tcReplay = tc.output.replay?.data as { blocks: { type: string; thoughtSignature?: string }[] };
  const toolSig = tcReplay.blocks[0]?.thoughtSignature;
  assert.ok(typeof toolSig === "string" && toolSig.length > 0, "Gemini functionCall thoughtSignature must be stored");

  const tf = await replayFixture(f.toolFollowup, {
    reasoning: "low",
    tools: [WEATHER_TOOL],
    messages: [
      { role: "user", text: "Call get_weather for Osaka." },
      { role: "assistant", output: tc.output, source: { providerId: PROVIDER, modelId: "gemini-4-hydrogen" } },
      {
        role: "toolResult",
        toolCallId: toolBlock.id,
        toolName: toolBlock.name,
        isError: false,
        content: [{ type: "text", text: '{"tempC":19,"condition":"cloudy"}' }],
      },
    ],
  });
  assert.equal(tf.output.outcome, "completed");
  assert.match(tf.output.blocks[0]?.type === "text" ? tf.output.blocks[0].text : "", /19°C/);
  const tfBody = tf.requests[0]?.body as { contents: { role: string; parts: { thoughtSignature?: string }[] }[] };
  assert.ok(tfBody.contents.some((c) => c.role === "model" && c.parts.some((p) => p.thoughtSignature === toolSig)));

  // `MAX_TOKENS` chunk carrying `continuationToken`.
  const trunc = await replayFixture(f.truncated, { maxOutputTokens: 16 });
  assert.equal(trunc.output.outcome, "truncated");
  assert.equal(trunc.output.rawFinishReason, "MAX_TOKENS");
  assert.equal(trunc.output.usage?.reasoningTokens, 16);
});

test("all four protocols classify recorded real 401/404 new_api_error responses accurately (including Gemini string error.code)", async () => {
  for (const protocol of [
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
    "google-generative-ai",
  ] as const) {
    const unauthorized = await replayFixture(FIXTURES.streams[protocol].error401);
    assert.equal(unauthorized.output.outcome, "failed", `${protocol} 401`);
    assert.equal(unauthorized.output.error?.code, ModelErrorCode.unauthorized, `${protocol} 401 code`);

    const notFound = await replayFixture(FIXTURES.streams[protocol].error404);
    assert.equal(notFound.output.outcome, "failed", `${protocol} 404`);
    assert.equal(notFound.output.error?.code, ModelErrorCode.notFound, `${protocol} 404 code`);
  }

  // Real undici connect-timeout message captured during live recording (2026-12-05).
  assert.equal(
    classifyError(
      "fetch failed: Connect Timeout Error (attempted addresses: 198.51.100.1:443, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)",
    ),
    ModelErrorCode.timeout,
  );
  // Observed HTTP 429 with quota wording still prefers `model.quota_exceeded`.
  assert.equal(
    classifyError('{"error":{"code":"","message":"Insufficient balance"}}', 429),
    ModelErrorCode.quotaExceeded,
  );
});

test("listRemoteModels parses real recorded OpenAI, Anthropic, and nullable Google /v1beta/models responses", async () => {
  for (const protocol of ["openai-completions", "anthropic-messages", "google-generative-ai"] as const) {
    const fixture = FIXTURES.modelLists[protocol];
    const adapter = createAdapter({
      logger: quiet,
      fetch: async () => toResponse(fixture),
    });
    const list = await adapter.listRemoteModels(
      {
        providerId: PROVIDER,
        protocol,
        baseUrl: baseUrlFor(protocol),
        apiKey: FAKE_KEY,
        headers: {},
        compat: null,
      },
      new AbortController().signal,
    );
    assert.equal(list.length, 16, `${protocol} must return all 16 models`);
    const deepseek = list.find((m) => m.modelId === "deepseek-v4.1-flash");
    assert.ok(deepseek !== undefined);
    if (protocol === "openai-completions") {
      assert.deepEqual(deepseek.protocols, [
        "openai-completions",
        "openai-responses",
        "anthropic-messages",
        "google-generative-ai",
      ]);
      const gemini = list.find((m) => m.modelId === "gemini-4-hydrogen");
      assert.deepEqual(gemini?.protocols, ["google-generative-ai", "openai-completions"]);
    } else if (protocol === "anthropic-messages") {
      // Native Anthropic `/v1/models` returns `display_name` without `supported_endpoint_types`.
      assert.equal(deepseek.name, "deepseek-v4.1-flash");
      assert.equal(deepseek.protocols, undefined);
    } else {
      // Explicit JSON `null` limits on Google gateway must be omitted rather than dropping the entire entry.
      assert.equal(deepseek.contextWindow, undefined);
      assert.equal(deepseek.maxOutputTokens, undefined);
    }
  }
});
