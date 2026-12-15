// Tests for the Host plugin `model-pi-ai`. Nothing here uses the network: pi-ai's faux entry, hand-made event
// streams, or a fake `fetch` answering with the hand-written fixtures.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import {
  type AssistantMessageEvent,
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type AssistantMessage as PiAssistantMessage,
} from "@earendil-works/pi-ai";
import { type JsonObject, newId, SokamiError } from "@sokami/contracts";
import type { AdapterCall, AdapterEndpoint, ModelAdapter } from "@sokami/host-models";
import type {
  AssistantOutput,
  CacheRetention,
  ModelMessage,
  ModelProtocol,
  ModelStreamEvent,
  ReasoningLevel,
} from "@sokami/host-models/protocol";
import { createAdapter, type ProtocolApi, parseRetryAfterMs } from "./adapter.ts";
import {
  bareModelId,
  baseCompat,
  type CatalogEntry,
  createCatalogLookup,
  createModelSpecLookup,
  describeEntry,
  describeFromCatalog,
  FALLBACK_COMPAT_KEY,
  filterCompatForProtocol,
  MODEL_INTRINSIC_COMPAT_KEYS,
  nativeLevel,
  readCatalog,
} from "./catalog.ts";
import { classifyError } from "./classify.ts";
import * as plugin from "./index.ts";
import { listUrl, RAW_BODY_MAX_LENGTH } from "./list.ts";
import { ADAPTER_ID, prefixFingerprint, readReplay } from "./replay.ts";
import {
  applyAnthropicDualSystemBreakpoints,
  applyAnthropicStaticBootstrapBreakpoint,
  applyQwenCacheControl,
  buildContext,
  buildModel,
  buildOptions,
  countAnthropicCacheBreakpoints,
  deriveAnthropicUserId,
  enforceAnthropicMonotonicTtl,
  ensureResponsesFunctionCallStatus,
  isWhitelistedLongCacheHost,
  mergeAnthropicBetaHeader,
  NO_KEY,
  stripCustomAnthropicBetaHeader,
} from "./request.ts";
import { fixtureResponse } from "./sse-fixtures.ts";
import { createFauxAdapter } from "./testing.ts";

const PROVIDER = newId("mpr");
const KEY = "sk-test-0123456789abcdef";
const BASE = "https://relay.example.test/v1";
const PROTOCOLS: readonly ModelProtocol[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
];
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const quiet = { warn: () => {} };

interface CallOptions {
  protocol?: ModelProtocol;
  baseUrl?: string;
  fullUrl?: boolean;
  apiKey?: string | undefined;
  authMode?: "default" | "bearer";
  cacheRetention?: CacheRetention;
  headers?: Record<string, string>;
  compat?: JsonObject | null;
  modelCompat?: JsonObject | null;
  providerProtocol?: ModelProtocol;
  modelId?: string;
  maxOutputTokens?: number;
  contextWindow?: number;
  estimatedInputTokens?: number;
  levels?: AdapterCall["model"]["reasoningLevels"];
  reasoningOffParam?: string | null;
  system?: string;
  messages?: ModelMessage[];
  tools?: AdapterCall["request"]["tools"];
  toolTimeline?: AdapterCall["request"]["toolTimeline"];
  toolChoice?: AdapterCall["request"]["toolChoice"];
  temperature?: number;
  cacheKey?: string;
  cacheWarming?: boolean;
  input?: AdapterCall["model"]["input"];
  reasoning?: ReasoningLevel;
}

function makeCall(options: CallOptions = {}): AdapterCall {
  return {
    endpoint: {
      providerId: PROVIDER,
      protocol: options.protocol ?? "anthropic-messages",
      baseUrl: options.baseUrl ?? BASE,
      ...(options.fullUrl === undefined ? {} : { fullUrl: options.fullUrl }),
      apiKey: "apiKey" in options ? options.apiKey : KEY,
      ...(options.authMode === undefined ? {} : { authMode: options.authMode }),
      ...(options.cacheRetention === undefined ? {} : { cacheRetention: options.cacheRetention }),
      headers: options.headers ?? {},
      compat: options.compat ?? null,
      ...(options.modelCompat === undefined ? {} : { modelCompat: options.modelCompat }),
      ...(options.providerProtocol === undefined ? {} : { providerProtocol: options.providerProtocol }),
    },
    model: {
      modelId: options.modelId ?? "m-test",
      contextWindow: options.contextWindow ?? 200000,
      maxOutputTokens: options.maxOutputTokens ?? 8192,
      reasoningLevels: options.levels ?? [...LEVELS],
      ...(options.reasoningOffParam === undefined ? {} : { reasoningOffParam: options.reasoningOffParam }),
      input: options.input ?? ["text"],
    },
    request: {
      system: options.system ?? "be brief",
      ...(options.estimatedInputTokens === undefined ? {} : { estimatedInputTokens: options.estimatedInputTokens }),
      messages: options.messages ?? [{ role: "user", text: "hi" }],
      ...(options.tools === undefined ? {} : { tools: options.tools }),
      ...(options.toolTimeline === undefined ? {} : { toolTimeline: options.toolTimeline }),
      ...(options.toolChoice === undefined ? {} : { toolChoice: options.toolChoice }),
      ...(options.cacheKey === undefined ? {} : { cacheKey: options.cacheKey }),
      ...(options.cacheWarming === undefined ? {} : { cacheWarming: options.cacheWarming }),
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      reasoning: options.reasoning ?? "off",
    },
  };
}

async function collect(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function endOf(events: ModelStreamEvent[]): AssistantOutput {
  assert.equal(events.filter((event) => event.type === "end").length, 1, "exactly one end");
  const last = events.at(-1);
  assert.ok(last !== undefined && last.type === "end", "end is the last event");
  return last.output;
}

const live = (): AbortSignal => new AbortController().signal;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface SeenRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** A `fetch` that records what it is asked and answers with `respond`. */
function fakeFetch(respond: (request: SeenRequest) => Response | Promise<Response>) {
  const requests: SeenRequest[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const text = await request.text();
    const parsed: unknown = text === "" ? {} : JSON.parse(text);
    const seen: SeenRequest = {
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers),
      body: isRecord(parsed) ? parsed : {},
    };
    requests.push(seen);
    return respond(seen);
  };
  return { fetch, requests };
}

/** The adapter over a fake `fetch` that answers every model request with the protocol's fixture. */
function wired(respond?: (request: SeenRequest) => Response | Promise<Response>) {
  let protocol: ModelProtocol = "anthropic-messages";
  const { fetch, requests } = fakeFetch(respond ?? (() => fixtureResponse(protocol)));
  const adapter = createAdapter({ logger: quiet, fetch });
  return {
    adapter,
    requests,
    async run(options: CallOptions = {}): Promise<{ output: AssistantOutput; request: SeenRequest | undefined }> {
      protocol = options.protocol ?? "anthropic-messages";
      requests.length = 0;
      const output = endOf(await collect(adapter.stream(makeCall(options), live())));
      return { output, request: requests[0] };
    },
  };
}

const ZERO_USAGE: PiAssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function piMessage(overrides: Partial<PiAssistantMessage> = {}): PiAssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "anthropic-messages",
    provider: PROVIDER,
    model: "m-test",
    usage: ZERO_USAGE,
    stopReason: "stop",
    timestamp: 0,
    ...overrides,
  };
}

/** An adapter whose three protocols replay the given pi-ai events, then close the stream. */
function scripted(events: readonly AssistantMessageEvent[]): ModelAdapter {
  const api: ProtocolApi = {
    streamSimple: () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        for (const event of events) stream.push(event);
        stream.end();
      });
      return stream;
    },
  };
  return createAdapter({
    logger: quiet,
    fetch: () => Promise.reject(new Error("no network in this test")),
    apis: {
      "openai-completions": api,
      "openai-responses": api,
      "anthropic-messages": api,
      "google-generative-ai": api,
    },
  });
}

test("a reply of text becomes start, deltas, a block end and a completed end", async () => {
  const { adapter, faux } = createFauxAdapter(quiet);
  faux.setResponses([fauxAssistantMessage("hello world", { responseId: "resp_1" })]);
  const events = await collect(adapter.stream(makeCall(), live()));
  assert.equal(events[0]?.type, "start");
  const deltas = events.flatMap((event) => (event.type === "text.delta" ? [event] : []));
  assert.ok(deltas.length >= 1 && deltas.every((event) => event.index === 0));
  assert.equal(deltas.map((event) => event.text).join(""), "hello world");
  assert.deepEqual(events.at(-2), { type: "block.end", index: 0, block: { type: "text", text: "hello world" } });
  const output = endOf(events);
  assert.equal(output.outcome, "completed");
  assert.deepEqual(output.blocks, [{ type: "text", text: "hello world" }]);
  assert.equal(output.error, undefined);
  assert.ok(output.usage !== undefined && output.usage.outputTokens > 0);
  assert.deepEqual(output.replay, {
    adapter: "model-pi-ai",
    version: 1,
    data: {
      protocol: "anthropic-messages",
      baseUrl: BASE,
      blocks: [{ type: "text" }],
      responseId: "resp_1",
      prefix: prefixFingerprint("be brief", [{ role: "user", text: "hi" }]),
    },
  });
});

test("thinking and text keep their indexes, and the signature goes into replay only", async () => {
  const { adapter, faux } = createFauxAdapter(quiet);
  const thinking = fauxThinking("let me think");
  thinking.thinkingSignature = "sig-1";
  faux.setResponses([fauxAssistantMessage([thinking, fauxText("answer")])]);
  const events = await collect(adapter.stream(makeCall({ protocol: "openai-responses", reasoning: "low" }), live()));
  const ends = events.flatMap((event) => (event.type === "block.end" ? [event] : []));
  assert.deepEqual(
    ends.map((event) => [
      event.index,
      event.block.type,
      event.block.type === "toolCall" ? event.block.name : event.block.text,
    ]),
    [
      [0, "thinking", "let me think"],
      [1, "text", "answer"],
    ],
  );
  const first = ends[0]?.block;
  assert.ok(first?.type === "thinking" && typeof first.durationMs === "number" && first.durationMs >= 0);
  assert.ok(events.some((event) => event.type === "thinking.delta" && event.index === 0));
  const output = endOf(events);
  assert.equal(output.outcome, "completed");
  assert.ok(!JSON.stringify(output.blocks).includes("sig-1"));
  assert.deepEqual(output.replay?.data, {
    protocol: "openai-responses",
    baseUrl: BASE,
    blocks: [{ type: "thinking", signature: "sig-1" }, { type: "text" }],
  });
});

test("an error in mid-stream fails the request and keeps what was received", async () => {
  const { adapter, faux } = createFauxAdapter(quiet);
  faux.setResponses([
    fauxAssistantMessage("partial text here", { stopReason: "error", errorMessage: "529: overloaded" }),
  ]);
  const output = endOf(await collect(adapter.stream(makeCall(), live())));
  assert.equal(output.outcome, "failed");
  assert.deepEqual(output.error, {
    code: "model.server_error",
    message: "Provider server error",
    rawMessage: "529: overloaded",
  });
  assert.deepEqual(output.blocks, [{ type: "text", text: "partial text here" }]);
  assert.equal(output.replay, undefined);
});

test("an abort ends the stream as interrupted at once, with the text so far", async () => {
  const { adapter, faux } = createFauxAdapter(quiet);
  const long = "one two three four five six seven eight nine ten eleven twelve";
  faux.setResponses([fauxAssistantMessage(long)]);
  const controller = new AbortController();
  const events: ModelStreamEvent[] = [];
  for await (const event of adapter.stream(makeCall(), controller.signal)) {
    events.push(event);
    if (event.type === "text.delta") controller.abort();
  }
  const output = endOf(events);
  assert.equal(output.outcome, "interrupted");
  assert.equal(output.error, undefined);
  assert.equal(output.replay, undefined);
  const [block] = output.blocks;
  assert.ok(block !== undefined && block.type === "text" && block.text.length > 0 && block.text.length < long.length);
  assert.ok(long.startsWith(block.text));
  // No block end for a block that did not finish.
  assert.ok(!events.some((event) => event.type === "block.end"));

  // Already aborted: pi-ai is not called.
  const calls = faux.state.callCount;
  assert.deepEqual(await collect(adapter.stream(makeCall(), AbortSignal.abort())), [
    { type: "end", output: { blocks: [], outcome: "interrupted" } },
  ]);
  assert.equal(faux.state.callCount, calls);
});

test("abortAll ends the calls under way as interrupted", async () => {
  const { adapter, faux } = createFauxAdapter(quiet);
  faux.setResponses([fauxAssistantMessage("one two three four five six seven eight nine ten eleven twelve")]);
  const events: ModelStreamEvent[] = [];
  for await (const event of adapter.stream(makeCall(), live())) {
    events.push(event);
    if (event.type === "text.delta") adapter.abortAll();
  }
  assert.equal(endOf(events).outcome, "interrupted");
});

test("a tool call succeeds with structured blocks, empty replies fail, and cut-off replies truncate", async () => {
  const { adapter, faux } = createFauxAdapter(quiet);
  faux.setResponses([
    fauxAssistantMessage([fauxText("calling"), fauxToolCall("read", { path: "a" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("glob", { pattern: "*.ts" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxThinking("only thinking")]),
    fauxAssistantMessage("   "),
    fauxAssistantMessage("cut", { stopReason: "length" }),
  ]);
  const toolEvents = await collect(adapter.stream(makeCall(), live()));
  assert.ok(toolEvents.some((event) => event.type === "toolcall.start" && event.name === "read"));
  const tool = endOf(toolEvents);
  assert.equal(tool.outcome, "completed");
  assert.equal(tool.error, undefined);
  assert.equal(tool.blocks.length, 2);
  assert.deepEqual(tool.blocks[0], { type: "text", text: "calling" });
  assert.equal(tool.blocks[1]?.type, "toolCall");
  if (tool.blocks[1]?.type === "toolCall") {
    assert.equal(tool.blocks[1].name, "read");
    assert.deepEqual(tool.blocks[1].arguments, { path: "a" });
  }
  assert.ok(tool.replay !== undefined);

  // Tool-call-only response (no assistant text) must succeed and not be rejected as empty_response.
  const toolOnly = endOf(await collect(adapter.stream(makeCall(), live())));
  assert.equal(toolOnly.outcome, "completed");
  assert.equal(toolOnly.blocks.length, 1);
  assert.equal(toolOnly.blocks[0]?.type, "toolCall");

  const thinkingOnly = endOf(await collect(adapter.stream(makeCall(), live())));
  assert.equal(thinkingOnly.outcome, "failed");
  assert.deepEqual(thinkingOnly.error, { code: "model.empty_response", message: "Provider returned no content" });
  assert.equal(thinkingOnly.blocks.length, 1);

  const blank = endOf(await collect(adapter.stream(makeCall(), live())));
  assert.equal(blank.error?.code, "model.empty_response");

  const cut = endOf(await collect(adapter.stream(makeCall(), live())));
  assert.equal(cut.outcome, "truncated");
  assert.ok(cut.replay !== undefined);
});

test("what pi-ai's final message says decides the outcome", async () => {
  const text = (value: string): AssistantMessageEvent[] => {
    const partial = piMessage({ content: [{ type: "text", text: value }] });
    return [
      { type: "start", partial: piMessage() },
      { type: "text_start", contentIndex: 0, partial },
      { type: "text_delta", contentIndex: 0, delta: value, partial },
      { type: "text_end", contentIndex: 0, content: value, partial },
    ];
  };
  const run = async (events: AssistantMessageEvent[]): Promise<AssistantOutput> =>
    endOf(await collect(scripted(events).stream(makeCall(), live())));

  // Context overflow comes first, whatever the status says.
  const overflow = await run([
    {
      type: "error",
      reason: "error",
      error: piMessage({ stopReason: "error", errorMessage: "400 prompt is too long: 250000 tokens > 200000 maximum" }),
    },
  ]);
  assert.equal(overflow.error?.code, "model.context_overflow");

  for (const raw of ["refusal", "sensitive", "content_filter", "incomplete.content_filter"]) {
    const refused = await run([
      ...text("I can"),
      {
        type: "error",
        reason: "error",
        error: piMessage({ stopReason: "error", rawStopReason: raw, errorMessage: `Provider stopped with: ${raw}` }),
      },
    ]);
    assert.equal(refused.error?.code, "model.refused", raw);
    assert.equal(refused.rawFinishReason, raw);
    assert.deepEqual(refused.blocks, [{ type: "text", text: "I can" }]);
  }

  // The output limit in a gateway's own word: pi-ai knows only `max_output_tokens` and reports the rest as errors.
  const cutOff = await run([
    ...text("par"),
    {
      type: "error",
      reason: "error",
      error: piMessage({
        stopReason: "error",
        rawStopReason: "incomplete.length",
        errorMessage: "Response incomplete: length",
      }),
    },
  ]);
  assert.equal(cutOff.outcome, "truncated");
  assert.equal(cutOff.error, undefined);
  assert.equal(cutOff.rawFinishReason, "incomplete.length");
  assert.deepEqual(cutOff.blocks, [{ type: "text", text: "par" }]);
  assert.equal(cutOff.replay, undefined);

  // A stop reason nothing in this version asks for.
  const deferred = await run([
    ...text("x"),
    { type: "done", reason: "deferred", message: piMessage({ stopReason: "deferred" }) },
  ]);
  assert.equal(deferred.error?.code, "model.unknown");

  // The stream closes without a terminal event.
  const open = await run(text("half"));
  assert.deepEqual(open.error, {
    code: "model.unknown",
    message: "Model request failed",
    rawMessage: "pi-ai stream ended without a terminal event",
  });
  assert.deepEqual(open.blocks, [{ type: "text", text: "half" }]);

  // Usage: zeros mean pi-ai got none; the reasoning share is passed on when it is there.
  const content: PiAssistantMessage["content"] = [{ type: "text", text: "x" }];
  const noUsage = await run([...text("x"), { type: "done", reason: "stop", message: piMessage({ content }) }]);
  assert.equal(noUsage.outcome, "completed");
  assert.equal(noUsage.usage, undefined);
  const usage = { ...ZERO_USAGE, input: 10, output: 7, cacheRead: 3, cacheWrite: 2, reasoning: 4 };
  const withUsage = await run([
    ...text("x"),
    { type: "done", reason: "stop", message: piMessage({ content, usage, rawStopReason: "end_turn" }) },
  ]);
  assert.deepEqual(withUsage.usage, {
    inputTokens: 10,
    outputTokens: 7,
    cacheReadTokens: 3,
    cacheWriteTokens: 2,
    reasoningTokens: 4,
  });
  assert.equal(withUsage.rawFinishReason, "end_turn");
});

test("redacted thinking, deltas before a start, and an entry that throws", async () => {
  const redacted: PiAssistantMessage["content"][number] = {
    type: "thinking",
    thinking: "[Reasoning redacted]",
    thinkingSignature: "opaque",
    redacted: true,
  };
  const content: PiAssistantMessage["content"] = [redacted, { type: "text", text: "ok" }];
  const partial = piMessage({ content });
  const events = await collect(
    scripted([
      { type: "start", partial: piMessage() },
      { type: "start", partial: piMessage() },
      { type: "thinking_start", contentIndex: 0, partial },
      { type: "thinking_end", contentIndex: 0, content: "[Reasoning redacted]", partial },
      // No `text_start`, and an empty delta.
      { type: "text_delta", contentIndex: 1, delta: "", partial },
      { type: "text_delta", contentIndex: 1, delta: "ok", partial },
      { type: "text_end", contentIndex: 1, content: "ok", partial },
      { type: "done", reason: "stop", message: partial },
    ]).stream(makeCall(), live()),
  );
  assert.deepEqual(events.slice(0, -1), [
    { type: "start" },
    { type: "block.end", index: 0, block: { type: "thinking", text: "", redacted: true } },
    { type: "text.delta", index: 1, text: "ok" },
    { type: "block.end", index: 1, block: { type: "text", text: "ok" } },
  ]);
  const output = endOf(events);
  assert.deepEqual(output.blocks, [
    { type: "thinking", text: "", redacted: true },
    { type: "text", text: "ok" },
  ]);
  assert.ok(isRecord(output.replay?.data));
  assert.deepEqual(output.replay.data.blocks, [
    { type: "thinking", signature: "opaque", redacted: true },
    { type: "text" },
  ]);

  const throwing = createAdapter({
    logger: quiet,
    fetch: () => Promise.reject(new Error("unused")),
    apis: {
      "anthropic-messages": {
        streamSimple: () => {
          throw new Error("cannot build the request");
        },
      },
    },
  });
  assert.deepEqual(await collect(throwing.stream(makeCall(), live())), [
    {
      type: "end",
      output: {
        blocks: [],
        outcome: "failed",
        error: { code: "model.unknown", message: "Model request failed", rawMessage: "cannot build the request" },
      },
    },
  ]);
});

test("preflighted short contexts keep room for a real answer on the wire, without changing warmers or other calls", async () => {
  const { run } = wired();
  const small = { system: "a".repeat(30500), contextWindow: 12000, maxOutputTokens: 512, levels: [] };
  const bounded = { ...small, estimatedInputTokens: 9000 };
  for (const [protocol, key] of [
    ["openai-completions", "max_completion_tokens"],
    ["openai-responses", "max_output_tokens"],
    ["anthropic-messages", "max_tokens"],
  ] as const) {
    const { request } = await run({ ...bounded, protocol });
    assert.equal(request?.body[key], 512, protocol);
    assert.ok(!("estimatedInputTokens" in (request?.body ?? {})));
  }
  const google = await run({ ...bounded, protocol: "google-generative-ai" });
  assert.ok(google.request);
  assert.equal((google.request.body.generationConfig as Record<string, unknown>).maxOutputTokens, 512);
  const cap = async (opts: CallOptions) =>
    (await run({ ...opts, protocol: "anthropic-messages" })).request?.body.max_tokens;
  assert.equal(await cap(small), 1);
  assert.equal(await cap({ ...bounded, estimatedInputTokens: 9900 }), 300);
  assert.equal(await cap({ ...bounded, cacheWarming: true }), 1);
  assert.equal(await cap({ ...bounded, contextWindow: 200000 }), 512);
});

test("each protocol sends one request to its own path, with its own auth header and fields", async () => {
  const { run } = wired();
  const completions = await run({ protocol: "openai-completions", headers: { "X-Team": "blue" } });
  assert.equal(completions.output.outcome, "completed");
  assert.deepEqual(completions.output.blocks, [{ type: "text", text: "hello" }]);
  assert.equal(completions.request?.method, "POST");
  assert.equal(completions.request?.url, `${BASE}/chat/completions`);
  assert.equal(completions.request?.headers.authorization, `Bearer ${KEY}`);
  assert.equal(completions.request?.headers["x-team"], "blue");
  assert.deepEqual(completions.request?.body, {
    model: "m-test",
    // A model that can think gets the system prompt in the `developer` role.
    messages: [
      { role: "developer", content: "be brief" },
      { role: "user", content: "hi" },
    ],
    stream: true,
    stream_options: { include_usage: true },
    store: false,
    max_completion_tokens: 8192,
  });
  const plain = await run({ protocol: "openai-completions", levels: [], compat: { maxTokensField: "max_tokens" } });
  assert.deepEqual(plain.request?.body.messages, [
    { role: "system", content: "be brief" },
    { role: "user", content: "hi" },
  ]);
  assert.equal(plain.request?.body.max_tokens, 8192);
  assert.ok(!("max_completion_tokens" in (plain.request?.body ?? {})));

  const responses = await run({ protocol: "openai-responses" });
  assert.equal(responses.output.outcome, "completed");
  assert.equal(responses.request?.url, `${BASE}/responses`);
  assert.equal(responses.request?.headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(responses.request?.body, {
    model: "m-test",
    input: [
      { role: "developer", content: "be brief" },
      { role: "user", content: [{ type: "input_text", text: "hi" }] },
    ],
    stream: true,
    store: false,
    max_output_tokens: 8192,
  });
  assert.ok(isRecord(responses.output.replay?.data));
  assert.equal(responses.output.replay.data.responseId, "resp_1");

  // The Anthropic SDK appends `/v1/messages` to the base URL as it is.
  const anthropic = await run({ protocol: "anthropic-messages", baseUrl: "https://relay.example.test" });
  assert.equal(anthropic.output.outcome, "completed");
  assert.equal(anthropic.request?.url, "https://relay.example.test/v1/messages?beta=true");
  assert.equal(anthropic.request?.headers["x-api-key"], KEY);
  assert.equal(anthropic.request?.headers.authorization, undefined);
  assert.equal(anthropic.request?.body.max_tokens, 8192);
  assert.equal(anthropic.request?.body.stream, true);
  assert.deepEqual(anthropic.request?.body.system, [
    { type: "text", text: "be brief", cache_control: { type: "ephemeral" } },
  ]);
  assert.equal(
    (await run({ protocol: "anthropic-messages", baseUrl: `${BASE}/` })).request?.url,
    `${BASE}/v1/messages?beta=true`,
  );

  // An empty system prompt is left out of all four.
  for (const protocol of PROTOCOLS) {
    const { request } = await run({ protocol, system: "" });
    assert.ok(!JSON.stringify(request?.body).includes("developer"), protocol);
    assert.ok(!("system" in (request?.body ?? {})), protocol);
    assert.ok(!("systemInstruction" in (request?.body ?? {})), protocol);
  }
});

test("every thinking level is sent as configured, and off sends no thinking parameter", async () => {
  const { run, requests } = wired();
  for (const protocol of PROTOCOLS) {
    const off = await run({ protocol, maxOutputTokens: 64000 });
    assert.equal(requests.length, 1);
    for (const key of ["reasoning_effort", "reasoning", "include", "thinking", "output_config"]) {
      assert.ok(!(key in (off.request?.body ?? {})), `${protocol} off ${key}`);
    }
  }
  const budgets = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 16384, max: 16384 };
  for (const level of LEVELS) {
    const completions = await run({ protocol: "openai-completions", reasoning: level });
    assert.equal(completions.request?.body.reasoning_effort, level);

    const responses = await run({ protocol: "openai-responses", reasoning: level });
    assert.deepEqual(responses.request?.body.reasoning, { effort: level, summary: "auto" });
    assert.deepEqual(responses.request?.body.include, ["reasoning.encrypted_content"]);

    const anthropic = await run({ protocol: "anthropic-messages", reasoning: level, maxOutputTokens: 64000 });
    assert.deepEqual(
      anthropic.request?.body.thinking,
      { type: "enabled", budget_tokens: budgets[level], display: "summarized" },
      level,
    );

    const adaptive = await run({
      protocol: "anthropic-messages",
      reasoning: level,
      compat: { forceAdaptiveThinking: true },
    });
    assert.deepEqual(adaptive.request?.body.thinking, { type: "adaptive", display: "summarized" });
    // pi-ai's Anthropic effort has no `minimal`.
    assert.deepEqual(adaptive.request?.body.output_config, { effort: level === "minimal" ? "low" : level });
    assert.equal(requests.length, 1);
  }
  // The budget stays below the output limit.
  const small = await run({ protocol: "anthropic-messages", reasoning: "high", maxOutputTokens: 8192 });
  assert.deepEqual(small.request?.body.thinking, { type: "enabled", budget_tokens: 7168, display: "summarized" });
  // A model that does not think never gets a thinking parameter.
  const none = await run({ protocol: "openai-responses", levels: [] });
  assert.ok(!("reasoning" in (none.request?.body ?? {})));
});

test("without a key a placeholder is sent, unless a header authenticates the request", async () => {
  const { run } = wired();
  for (const protocol of ["openai-completions", "openai-responses"] as const) {
    const bare = await run({ protocol, apiKey: undefined });
    assert.equal(bare.output.outcome, "completed");
    assert.equal(bare.request?.headers.authorization, `Bearer ${NO_KEY}`);
    const header = await run({ protocol, apiKey: undefined, headers: { authorization: "Bearer from-header-123456" } });
    assert.equal(header.request?.headers.authorization, "Bearer from-header-123456");
  }
  const bare = await run({ apiKey: undefined });
  assert.equal(bare.request?.headers["x-api-key"], NO_KEY);
  const header = await run({ apiKey: undefined, headers: { "X-Api-Key": "from-header-123456" } });
  assert.equal(header.output.outcome, "completed");
  assert.equal(header.request?.headers["x-api-key"], "from-header-123456");
  // A blank header does not count.
  const blank = await run({ protocol: "openai-completions", apiKey: undefined, headers: { "X-Other": "1" } });
  assert.equal(blank.request?.headers.authorization, `Bearer ${NO_KEY}`);
});

test("the environment does not change the request", async (t) => {
  const { run } = wired();
  const before = await run({ baseUrl: "https://api.anthropic.com" });
  const saved = process.env.PI_CACHE_RETENTION;
  process.env.PI_CACHE_RETENTION = "long";
  t.after(() => {
    if (saved === undefined) delete process.env.PI_CACHE_RETENTION;
    else process.env.PI_CACHE_RETENTION = saved;
  });
  const after = await run({ baseUrl: "https://api.anthropic.com" });
  assert.deepEqual(after.request?.body, before.request?.body);
  assert.ok(!JSON.stringify(after.request?.body).includes("1h"));
});

test("an Anthropic OAuth token is refused before anything is sent", async () => {
  const { run, requests } = wired();
  const { output } = await run({ apiKey: "sk-ant-oat01-abcdefghijklmnop" });
  assert.deepEqual(output, {
    blocks: [],
    outcome: "failed",
    error: {
      code: "model.unauthorized",
      message: "Provider rejected the credentials",
      rawMessage: "OAuth access tokens are not supported",
    },
  });
  assert.equal(requests.length, 0);
  // The same text is an ordinary key to the other protocols.
  assert.equal(
    (await run({ protocol: "openai-completions", apiKey: "sk-ant-oat01-abcdefghijklmnop" })).output.outcome,
    "completed",
  );
});

test("a failing request is sent once and classified by what came back", async () => {
  const cases: [string, () => Response, string][] = [
    ["500", () => new Response('{"error":{"message":"boom"}}', { status: 500 }), "model.server_error"],
    ["401", () => new Response('{"error":{"message":"bad key"}}', { status: 401 }), "model.unauthorized"],
    ["404", () => new Response("not here", { status: 404 }), "model.not_found"],
    ["429", () => new Response('{"error":{"message":"slow down"}}', { status: 429 }), "model.rate_limited"],
    [
      "network",
      () => {
        throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:9") });
      },
      "model.network",
    ],
  ];
  for (const [name, respond, code] of cases) {
    const { run, requests } = wired(respond);
    for (const protocol of PROTOCOLS) {
      const { output } = await run({ protocol });
      assert.equal(output.outcome, "failed", `${name} ${protocol}`);
      assert.equal(output.error?.code, code, `${name} ${protocol}: ${output.error?.rawMessage}`);
      assert.equal(requests.length, 1, `${name} ${protocol}: one request`);
      // The key is not in the error text the adapter hands on.
      assert.ok(!JSON.stringify(output).includes(KEY));
    }
  }
});

test("error text is classified by its status first, then by its wording", () => {
  // Source `pi-ai 1.5.2`: the text pi-ai made of a constructed response in this file's fake `fetch`.
  // Source `constructed`: written after the service's documented error body; replace them with received texts
  // as those are met.
  // Source `received`: the text the adapter handed on for a real response, with the service and the date. The
  // requests carried a made-up key (`sk-invalid-0000000000000000`); the services mask it themselves.
  const samples: [string, string, string][] = [
    [
      '401: {"message":"Incorrect API key provided: sk-inval***************0000. You can find your API key at https://platform.openai.com/account/api-keys.","type":"invalid_request_error","code":"invalid_api_key","param":null}',
      "model.unauthorized",
      "received 2026-11-22, api.openai.com, openai-completions",
    ],
    [
      'mpr_01m7zswhg614frr240txygk438 API error (401): {"message":"Incorrect API key provided: sk-inval***************0000. You can find your API key at https://platform.openai.com/account/api-keys.","type":"invalid_request_error","code":"invalid_api_key","param":null}',
      "model.unauthorized",
      "received 2026-11-22, api.openai.com, openai-responses",
    ],
    [
      '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"},"request_id":"req_011ChGe3Jn4z7mEADQUg2xMC"}',
      "model.unauthorized",
      "received 2026-11-22, api.anthropic.com, anthropic-messages",
    ],
    [
      '401: {"message":"Authentication Fails, Your api key: ****0000 is invalid (request_id: a3271273-cf0d-4b1f-b33d-0266b0a2ea02)","type":"authentication_error","param":null,"code":"invalid_request_error"}',
      "model.unauthorized",
      "received 2026-11-22, api.deepseek.com, openai-completions",
    ],
    // The path of the address is wrong (`/v9`, `/nope`): the services answer 404 with an empty body.
    [
      "404 status code (no body)",
      "model.not_found",
      "received 2026-11-22, api.openai.com and api.anthropic.com, openai-completions and anthropic-messages",
    ],
    [
      "mpr_01m7zswhg614frr240txygk438 API error (404): 404 status code (no body)",
      "model.not_found",
      "received 2026-11-22, api.openai.com, openai-responses",
    ],
    // A host name that does not exist. On the machine this was met on, such names resolve to an address that
    // then drops the connection, so the text is not `ENOTFOUND`.
    [
      "Connection error.: Client network socket disconnected before secure TLS connection was established (ECONNRESET)",
      "model.network",
      "received 2026-11-22, no-such-host.invalid, all three",
    ],
    ['401: {"message":"bad key"}', "model.unauthorized", "pi-ai 1.5.2, openai-completions"],
    ['mpr_x API error (401): {"message":"bad key"}', "model.unauthorized", "pi-ai 1.5.2, openai-responses"],
    ['401 {"error":{"message":"bad key"}}', "model.unauthorized", "pi-ai 1.5.2, anthropic-messages"],
    [
      '403 {"type":"error","error":{"type":"permission_error","message":"denied"}}',
      "model.unauthorized",
      "constructed",
    ],
    ["404 not here", "model.not_found", "pi-ai 1.5.2, openai-completions"],
    ["mpr_x API error (404): 404 not here", "model.not_found", "pi-ai 1.5.2, openai-responses"],
    ['402: {"error":{"message":"Payment Required"}}', "model.quota_exceeded", "constructed"],
    [
      '429: {"error":{"message":"You exceeded your current quota","code":"insufficient_quota"}}',
      "model.quota_exceeded",
      "constructed, OpenAI",
    ],
    ["Insufficient Balance", "model.quota_exceeded", "constructed, DeepSeek"],
    ['429: {"error":{"message":"Rate limit reached for requests"}}', "model.rate_limited", "constructed, OpenAI"],
    ['429 {"type":"error","error":{"type":"rate_limit_error","message":"slow"}}', "model.rate_limited", "constructed"],
    ["Too Many Requests", "model.rate_limited", "constructed"],
    ['400: {"error":{"message":"Unsupported parameter: reasoning_effort"}}', "model.invalid_request", "constructed"],
    ["413 Payload Too Large", "model.invalid_request", "constructed"],
    ['422: {"detail":"model is required"}', "model.invalid_request", "constructed"],
    ['500: {"message":"boom"}', "model.server_error", "pi-ai 1.5.2, openai-completions"],
    ['mpr_x API error (500): {"message":"boom"}', "model.server_error", "pi-ai 1.5.2, openai-responses"],
    [
      '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      "model.server_error",
      "constructed",
    ],
    ["Request timed out.", "model.timeout", "constructed, openai SDK"],
    ["connect ETIMEDOUT 10.0.0.1:443", "model.timeout", "constructed"],
    ["Connection error.: connect ECONNREFUSED 127.0.0.1:9", "model.network", "pi-ai 1.5.2, all three"],
    ["Connection error.: getaddrinfo ENOTFOUND nope.example.test", "model.network", "constructed"],
    ["terminated", "model.network", "constructed, undici"],
    ["Anthropic stream ended before message_stop", "model.network", "constructed, pi-ai wording"],
    ["Stream ended without finish_reason", "model.network", "constructed, pi-ai wording"],
    ["something nobody has seen before", "model.unknown", "constructed"],
    ["", "model.unknown", "constructed"],
    // A number further in is not a status.
    ["the model returned 500 words", "model.unknown", "constructed"],
  ];
  for (const [text, code, source] of samples) {
    assert.equal(classifyError(text), code, `${text} (${source})`);
  }
  const codes = new Set(samples.map((sample) => sample[1]));
  for (const code of [
    "model.unauthorized",
    "model.not_found",
    "model.quota_exceeded",
    "model.rate_limited",
    "model.invalid_request",
    "model.server_error",
    "model.timeout",
    "model.network",
    "model.unknown",
  ]) {
    assert.ok(codes.has(code), `${code} has a sample`);
  }
});

function entry(provider: string, baseUrl: string, overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    id: "m-test",
    name: "M",
    api: "anthropic-messages",
    provider,
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1000000,
    maxTokens: 128000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...overrides,
  };
}

test("a catalogue entry on the provider's host lends everything, one of the same name only what is the model's", () => {
  const reseller = entry("a-reseller", "https://reseller.example/anthropic", {
    compat: { sendSessionAffinityHeaders: true, forceAdaptiveThinking: true },
    thinkingLevelMap: { off: null, xhigh: "extra" },
  });
  const official = entry("official", "https://API.official.example", {
    compat: {
      forceAdaptiveThinking: true,
      supportsStrictTools: true,
      allowedFallbackModels: [
        { provider: "official", model: "other", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      ],
    },
    thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh-native" },
  });
  const broken = entry("broken", "{PLACEHOLDER}/v1");
  const find = createCatalogLookup(new Map([["anthropic-messages\nm-test", [reseller, official, broken]]]));

  const host = find("anthropic-messages", "https://api.official.example/v1", "m-test");
  assert.deepEqual([host?.kind, host?.entry.provider], ["host", "official"]);
  const name = find("anthropic-messages", "https://my-relay.example", "m-test");
  assert.deepEqual([name?.kind, name?.entry.provider], ["name", "a-reseller"]);
  assert.equal(find("anthropic-messages", "https://api.official.example", "m-other"), undefined);
  assert.equal(find("openai-responses", "https://api.official.example", "m-test"), undefined);
  // An address that does not parse matches nothing by host.
  assert.equal(find("anthropic-messages", "not a url", "m-test")?.kind, "name");

  assert.deepEqual(baseCompat(host), { forceAdaptiveThinking: true, supportsStrictTools: true });
  assert.deepEqual(baseCompat(name), { forceAdaptiveThinking: true });
  assert.deepEqual(baseCompat(undefined), {});
  assert.equal(nativeLevel(host, "xhigh"), "xhigh-native");
  assert.equal(nativeLevel(host, "minimal"), undefined);
  assert.equal(nativeLevel(host, "high"), undefined);
  assert.equal(nativeLevel(name, "xhigh"), undefined);

  const described = describeFromCatalog(name);
  assert.deepEqual(
    [described.contextWindow, described.maxOutputTokens, described.input],
    [1000000, 128000, ["text", "image"]],
  );
  assert.ok(!described.reasoningLevels.includes("off" as never));
  assert.deepEqual(describeFromCatalog(undefined), {
    contextWindow: 128000,
    maxOutputTokens: 8192,
    reasoningLevels: [],
    input: ["text"],
  });

  // The model description: the base under the provider's own `compat`, key by key.
  const onHost = buildModel(
    makeCall({ baseUrl: "https://api.official.example", compat: { supportsStrictTools: null, mine: 1 } }),
    host,
  );
  assert.deepEqual(onHost.compat, { forceAdaptiveThinking: true, supportsStrictTools: null, mine: 1 });
  assert.deepEqual(onHost.thinkingLevelMap, {
    off: null,
    minimal: "low",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh-native",
    max: "max",
  });
  const byName = buildModel(makeCall({ levels: ["high"] }), name);
  assert.deepEqual(byName.compat, { forceAdaptiveThinking: true });
  assert.deepEqual(byName.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: null,
    medium: null,
    high: "high",
    xhigh: null,
    max: null,
  });
  const unknown = buildModel(makeCall({ levels: [] }), undefined);
  assert.ok(!("compat" in unknown));
  assert.equal(unknown.reasoning, false);
  assert.deepEqual(
    [unknown.id, unknown.api, unknown.provider, unknown.baseUrl, unknown.contextWindow, unknown.maxTokens],
    ["m-test", "anthropic-messages", PROVIDER, BASE, 200000, 8192],
  );
  // The user's own fallback models are theirs to send.
  const own = buildModel(makeCall({ compat: { allowedFallbackModels: [] } }), host);
  assert.ok(isRecord(own.compat) && FALLBACK_COMPAT_KEY in own.compat);
});

test("the installed catalogue agrees with what this adapter assumes about it", () => {
  const table = readCatalog();
  assert.ok(table.size > 500);
  let withFallback = 0;
  for (const entries of table.values()) {
    for (const key of MODEL_INTRINSIC_COMPAT_KEYS) {
      const values = new Set(
        entries.flatMap((item) => {
          const compat: unknown = item.compat;
          return isRecord(compat) && key in compat ? [JSON.stringify(compat[key])] : [];
        }),
      );
      const first = entries[0];
      assert.ok(values.size <= 1, `${first?.api} ${first?.id}: entries disagree on ${key}`);
    }
    for (const item of entries) {
      const compat: unknown = item.compat;
      if (!isRecord(compat) || !(FALLBACK_COMPAT_KEY in compat)) continue;
      withFallback += 1;
      // Whatever the match, the fallback models never reach the model description.
      const find = createCatalogLookup(table);
      for (const baseUrl of [item.baseUrl, "https://my-relay.example"]) {
        const match = find("anthropic-messages", baseUrl, item.id);
        const description = buildModel(makeCall({ baseUrl, modelId: item.id }), match);
        assert.ok(!JSON.stringify(description).includes(FALLBACK_COMPAT_KEY), `${item.id} at ${baseUrl}`);
      }
    }
  }
  assert.ok(withFallback > 0, "the catalogue still has entries with fallback models");

  const { adapter } = createFauxAdapter(quiet);
  assert.deepEqual(
    adapter.describeModel({ protocol: "openai-completions", baseUrl: BASE }, "nobody-knows-this-model"),
    {
      contextWindow: 128000,
      maxOutputTokens: 8192,
      reasoningLevels: [],
      input: ["text"],
    },
  );
});

function assistant(
  output: AssistantOutput,
  source?: Partial<{ providerId: typeof PROVIDER; modelId: string }>,
): ModelMessage {
  return { role: "assistant", output, source: { providerId: PROVIDER, modelId: "m-test", ...source } };
}

test("replay is read back only when it is this adapter's, of this version, and fits the blocks", () => {
  const blocks: AssistantOutput["blocks"] = [
    { type: "thinking", text: "hm" },
    { type: "text", text: "ok" },
  ];
  const data = {
    protocol: "anthropic-messages",
    baseUrl: BASE,
    blocks: [{ type: "thinking", signature: "s" }, { type: "text" }],
  };
  const output = (replay: NonNullable<AssistantOutput["replay"]>): AssistantOutput => ({
    blocks,
    outcome: "completed",
    replay,
  });
  assert.equal(readReplay({ blocks, outcome: "completed" }).type, "none");
  assert.equal(readReplay(output({ adapter: "other", version: 1, data })).type, "none");
  assert.deepEqual(readReplay(output({ adapter: ADAPTER_ID, version: 2, data })), {
    type: "unreadable",
    reason: "version",
  });
  assert.deepEqual(readReplay(output({ adapter: ADAPTER_ID, version: 1, data: { ...data, extra: 1 } })), {
    type: "unreadable",
    reason: "invalid",
  });
  assert.deepEqual(readReplay(output({ adapter: ADAPTER_ID, version: 1, data: "text" })), {
    type: "unreadable",
    reason: "invalid",
  });
  assert.deepEqual(
    readReplay(output({ adapter: ADAPTER_ID, version: 1, data: { ...data, blocks: [{ type: "text" }] } })),
    {
      type: "unreadable",
      reason: "mismatch",
    },
  );
  assert.deepEqual(
    readReplay(
      output({ adapter: ADAPTER_ID, version: 1, data: { ...data, blocks: [{ type: "text" }, { type: "text" }] } }),
    ),
    { type: "unreadable", reason: "mismatch" },
  );
  assert.equal(readReplay(output({ adapter: ADAPTER_ID, version: 1, data })).type, "ok");

  // The fingerprint covers the system prompt and every earlier message, in order.
  const earlier: ModelMessage[] = [{ role: "user", text: "a" }, assistant({ blocks, outcome: "completed" })];
  const print = prefixFingerprint("sys", earlier);
  assert.match(print, /^[0-9a-f]{64}$/);
  assert.equal(prefixFingerprint("sys", earlier), print);
  assert.notEqual(prefixFingerprint("sys2", earlier), print);
  assert.notEqual(prefixFingerprint("sys", earlier.slice(0, 1)), print);
  assert.notEqual(prefixFingerprint("sys", [{ role: "user", text: "b" }, ...earlier.slice(1)]), print);
});

test("an earlier reply goes back with its native details, or as plain text", () => {
  const warnings: unknown[] = [];
  const logger = { warn: (message: string, fields: JsonObject) => warnings.push([message, fields]) };
  const blocks: AssistantOutput["blocks"] = [
    { type: "thinking", text: "hm", durationMs: 5 },
    { type: "text", text: "first answer" },
    { type: "text", text: "  " },
  ];
  const user: ModelMessage = { role: "user", text: "q1" };
  const replay = (protocol: ModelProtocol, prefix?: string): AssistantOutput["replay"] => ({
    adapter: ADAPTER_ID,
    version: 1,
    data: {
      protocol,
      baseUrl: BASE,
      responseId: "resp_9",
      ...(prefix === undefined ? {} : { prefix }),
      blocks: [{ type: "thinking", signature: "think-sig" }, { type: "text", signature: "text-sig" }, { type: "text" }],
    },
  });
  const build = (protocol: ModelProtocol, reply: ModelMessage, options: CallOptions = {}) => {
    const call = makeCall({
      protocol,
      system: "sys",
      messages: [user, reply, { role: "user", text: "q2" }],
      ...options,
    });
    return buildContext(call, buildModel(call, undefined), logger);
  };
  const completed = (value: AssistantOutput["replay"]): AssistantOutput =>
    value === undefined ? { blocks, outcome: "completed" } : { blocks, outcome: "completed", replay: value };

  const restored = build("openai-responses", assistant(completed(replay("openai-responses"))));
  assert.equal(restored.systemPrompt, "sys");
  assert.deepEqual(restored.messages[0], { role: "user", content: "q1", timestamp: 0 });
  const reply = restored.messages[1];
  assert.ok(reply?.role === "assistant");
  assert.deepEqual(reply.content, [
    { type: "thinking", thinking: "hm", thinkingSignature: "think-sig" },
    { type: "text", text: "first answer", textSignature: "text-sig" },
  ]);
  assert.deepEqual(
    [reply.api, reply.provider, reply.model, reply.responseId, reply.stopReason, reply.timestamp],
    ["openai-responses", PROVIDER, "m-test", "resp_9", "stop", 0],
  );
  assert.equal(restored.messages.length, 3);

  const textOnly = [{ type: "text", text: "first answer" }];
  const contentOf = (context: ReturnType<typeof build>): unknown => {
    const message = context.messages[1];
    return message?.role === "assistant" ? message.content : undefined;
  };
  // No replay, another adapter's, another provider, model, protocol or address: text only, and no warning.
  assert.deepEqual(contentOf(build("openai-responses", assistant(completed(undefined)))), textOnly);
  assert.deepEqual(
    contentOf(build("openai-responses", assistant(completed({ adapter: "other", version: 1, data: {} })))),
    textOnly,
  );
  const good = completed(replay("openai-responses"));
  assert.deepEqual(contentOf(build("openai-responses", assistant(good, { providerId: newId("mpr") }))), textOnly);
  assert.deepEqual(contentOf(build("openai-responses", assistant(good, { modelId: "m-other" }))), textOnly);
  assert.deepEqual(contentOf(build("openai-completions", assistant(good))), textOnly);
  assert.deepEqual(contentOf(build("openai-responses", assistant(good), { baseUrl: `${BASE}/` })), textOnly);
  assert.deepEqual(warnings, []);

  // Anthropic: thinking is signed against what came before it.
  const prefix = prefixFingerprint("sys", [user]);
  const same = build("anthropic-messages", assistant(completed(replay("anthropic-messages", prefix))));
  assert.deepEqual(contentOf(same), [
    { type: "thinking", thinking: "hm", thinkingSignature: "think-sig" },
    { type: "text", text: "first answer", textSignature: "text-sig" },
  ]);
  const moved = build("anthropic-messages", assistant(completed(replay("anthropic-messages", prefix))), {
    system: "another system prompt",
  });
  assert.deepEqual(contentOf(moved), [{ type: "text", text: "first answer", textSignature: "text-sig" }]);
  // A thinking block without a signature would be sent as text: it is dropped.
  const unsigned = completed({
    adapter: ADAPTER_ID,
    version: 1,
    data: {
      protocol: "anthropic-messages",
      baseUrl: BASE,
      prefix,
      blocks: [{ type: "thinking" }, { type: "text" }, { type: "text" }],
    },
  });
  assert.deepEqual(contentOf(build("anthropic-messages", assistant(unsigned))), textOnly);
  assert.deepEqual(warnings, []);

  // A replay that cannot be read does not fail the request; it is reported.
  const unreadable = completed({ adapter: ADAPTER_ID, version: 7, data: {} });
  assert.deepEqual(contentOf(build("openai-responses", assistant(unreadable))), textOnly);
  assert.deepEqual(warnings, [["replay discarded", { reason: "version", messageIndex: 1 }]]);

  // A stopped or failed reply goes back as a normal one; a reply without text does not go back at all.
  const failed = build("openai-responses", assistant({ blocks, outcome: "interrupted" }));
  const failedReply = failed.messages[1];
  assert.ok(failedReply?.role === "assistant" && failedReply.stopReason === "stop");
  const silent = build(
    "openai-responses",
    assistant({ blocks: [{ type: "thinking", text: "hm" }], outcome: "failed" }),
  );
  assert.deepEqual(
    silent.messages.map((message) => message.role),
    ["user", "user"],
  );
  const noSystem = build("openai-responses", assistant(good), { system: "" });
  assert.ok(!("systemPrompt" in noSystem));
});

test("a restored reply reaches the wire with its signature", async () => {
  const { run } = wired();
  const user: ModelMessage = { role: "user", text: "q1" };
  const output: AssistantOutput = {
    blocks: [
      { type: "thinking", text: "hm" },
      { type: "text", text: "first answer" },
    ],
    outcome: "completed",
    replay: {
      adapter: ADAPTER_ID,
      version: 1,
      data: {
        protocol: "anthropic-messages",
        baseUrl: "https://relay.example.test",
        prefix: prefixFingerprint("be brief", [user]),
        blocks: [{ type: "thinking", signature: "think-sig" }, { type: "text" }],
      },
    },
  };
  const { request } = await run({
    baseUrl: "https://relay.example.test",
    reasoning: "low",
    messages: [user, assistant(output), { role: "user", text: "q2" }],
  });
  const sent = JSON.stringify(request?.body.messages);
  assert.ok(sent.includes('"signature":"think-sig"'), sent);
  assert.ok(sent.includes("first answer") && sent.includes("q2"));
});

function endpoint(overrides: Partial<AdapterEndpoint> = {}): AdapterEndpoint {
  return {
    providerId: PROVIDER,
    protocol: "openai-completions",
    baseUrl: BASE,
    apiKey: KEY,
    headers: {},
    compat: null,
    ...overrides,
  };
}

test("the model list is asked once, at the tidied address, with the protocol's headers", async () => {
  assert.equal(listUrl({ protocol: "openai-completions", baseUrl: `${BASE}//` }), `${BASE}/models`);
  assert.equal(
    listUrl({ protocol: "openai-responses", baseUrl: "http://localhost:11434/v1" }),
    "http://localhost:11434/v1/models",
  );
  for (const baseUrl of ["https://a.example", "https://a.example/", "https://a.example/v1", "https://a.example/v1/"]) {
    assert.equal(listUrl({ protocol: "anthropic-messages", baseUrl }), "https://a.example/v1/models?limit=1000");
  }

  const body = {
    object: "list",
    data: [
      { id: "b-model", object: "model" },
      { id: "a-model", display_name: "A Model" },
      { id: "b-model" },
      { id: "" },
      { name: "no id" },
      "junk",
    ],
  };
  const { fetch, requests } = fakeFetch(() => Response.json(body));
  const adapter = createAdapter({ logger: quiet, fetch });
  assert.deepEqual(await adapter.listRemoteModels(endpoint({ headers: { "X-Team": "blue" } }), live()), [
    { modelId: "b-model" },
    { modelId: "a-model", name: "A Model" },
  ]);
  assert.equal(requests.length, 1);
  assert.deepEqual(
    [requests[0]?.method, requests[0]?.url, requests[0]?.headers.authorization, requests[0]?.headers.accept],
    ["GET", `${BASE}/models`, `Bearer ${KEY}`, "application/json"],
  );
  assert.equal(requests[0]?.headers["x-team"], "blue");

  await adapter.listRemoteModels(
    endpoint({ protocol: "anthropic-messages", headers: { "anthropic-version": "2099-01-01" } }),
    live(),
  );
  assert.deepEqual(
    [requests[1]?.url, requests[1]?.headers["x-api-key"], requests[1]?.headers["anthropic-version"]],
    [`${BASE}/models?limit=1000`, KEY, "2099-01-01"],
  );
  assert.equal(requests[1]?.headers.authorization, undefined);

  await adapter.listRemoteModels(endpoint({ apiKey: undefined }), live());
  assert.equal(requests[2]?.headers.authorization, undefined);
});

test("a model list that fails rejects with a classification, and an abort with the signal's reason", async () => {
  const rejects = async (respond: () => Response | Promise<Response>, code: string): Promise<SokamiError> => {
    const { fetch, requests } = fakeFetch(respond);
    const adapter = createAdapter({ logger: quiet, fetch });
    let caught: unknown;
    await adapter.listRemoteModels(endpoint(), live()).catch((thrown: unknown) => {
      caught = thrown;
    });
    assert.ok(caught instanceof SokamiError, `${code}: ${String(caught)}`);
    assert.equal(caught.code, code);
    assert.equal(requests.length, 1);
    return caught;
  };
  const unauthorized = await rejects(() => new Response('{"error":"bad key"}', { status: 401 }), "model.unauthorized");
  assert.equal(unauthorized.message, "Provider rejected the credentials");
  assert.deepEqual(unauthorized.details, { rawMessage: '401: {"error":"bad key"}' });
  await rejects(() => new Response("nope", { status: 404 }), "model.not_found");
  await rejects(() => new Response("x".repeat(5000), { status: 503 }), "model.server_error").then((error) => {
    assert.equal(String(error.details?.rawMessage).length, "503: ".length + RAW_BODY_MAX_LENGTH);
  });
  await rejects(() => new Response("<html>", { status: 200 }), "model.unknown");
  await rejects(() => Response.json({ models: [] }), "model.unknown");
  const network = await rejects(() => {
    throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND nope.example.test") });
  }, "model.network");
  assert.deepEqual(network.details, { rawMessage: "fetch failed: getaddrinfo ENOTFOUND nope.example.test" });

  // Aborted while waiting: the reason comes through as it is, not wrapped.
  const reason = new DOMException("stopped by the caller", "AbortError");
  const adapter = createAdapter({
    logger: quiet,
    fetch: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
  });
  const controller = new AbortController();
  const pending = adapter.listRemoteModels(endpoint(), controller.signal);
  controller.abort(reason);
  await assert.rejects(pending, (thrown) => thrown === reason);
  await assert.rejects(adapter.listRemoteModels(endpoint(), AbortSignal.abort(reason)), (thrown) => thrown === reason);
});

class FakeModels extends Service {
  readonly adapters: ModelAdapter[] = [];
  constructor(ctx: Context) {
    super(ctx, "models");
  }
  registerAdapter(adapter: ModelAdapter): () => void {
    const adapters = this.adapters;
    return this.ctx.effect(() => {
      adapters.push(adapter);
      return () => void adapters.splice(adapters.indexOf(adapter), 1);
    });
  }
}

test("the plugin registers one adapter for the three protocols and withdraws it on unload", async () => {
  const ctx = new Context();
  let models: FakeModels | undefined;
  await ctx.plugin({
    name: "fakes",
    apply(inner: Context) {
      models = new FakeModels(inner);
    },
  });
  assert.deepEqual(plugin.inject, ["models"]);
  assert.equal(plugin.name, "model-pi-ai");
  assert.equal(plugin.Config.safeParse({ anything: 1 }).success, false);
  const fiber = await ctx.plugin(plugin, plugin.Config.parse({}));
  assert.ok(models !== undefined);
  assert.equal(models.adapters.length, 1);
  assert.equal(models.adapters[0]?.id, "model-pi-ai");
  assert.deepEqual(models.adapters[0]?.protocols, [
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
    "google-generative-ai",
  ]);
  await fiber.dispose();
  assert.equal(models.adapters.length, 0);
  await ctx.fiber.dispose();
});

test("gateway cross-protocol and vendor-prefixed model specs resolve consistently across protocols", () => {
  assert.equal(bareModelId("openai/gpt-5.4"), "gpt-5.4");
  assert.equal(bareModelId("anthropic/claude-opus-4-6:thinking"), "claude-opus-4-6");
  const { adapter } = createFauxAdapter(quiet);

  // Claude Opus 4.6 served over OpenAI Completions / Responses on a gateway still gets 1M / 128k, not 128k / 8k.
  for (const protocol of PROTOCOLS) {
    const opus = adapter.describeModel({ protocol, baseUrl: BASE }, "claude-opus-4-6");
    assert.equal(opus.contextWindow, 1000000, `${protocol} claude-opus-4-6 contextWindow`);
    assert.equal(opus.maxOutputTokens, 128000, `${protocol} claude-opus-4-6 maxOutputTokens`);
    assert.ok(opus.reasoningLevels.length > 0, `${protocol} claude-opus-4-6 reasoning`);

    const gpt54 = adapter.describeModel({ protocol, baseUrl: BASE }, "gpt-5.4");
    const prefixedGpt54 = adapter.describeModel({ protocol, baseUrl: BASE }, "openai/gpt-5.4");
    assert.equal(gpt54.contextWindow, 1050000, `${protocol} gpt-5.4 contextWindow`);
    assert.equal(prefixedGpt54.contextWindow, 1050000, `${protocol} openai/gpt-5.4 contextWindow`);

    // gpt-5 must pick 400k (OpenAI) instead of Cloudflare AI Gateway's stale 128k.
    const gpt5 = adapter.describeModel({ protocol, baseUrl: BASE }, "gpt-5");
    assert.equal(gpt5.contextWindow, 400000, `${protocol} gpt-5 contextWindow`);
  }

  // Model spec lookup prefers higher capacity and official providers on ties.
  const lookup = createModelSpecLookup([
    entry("cloudflare-ai-gateway", "https://cf.example", {
      api: "openai-responses",
      id: "m-cap",
      contextWindow: 128000,
      maxTokens: 16000,
    }),
    entry("openai", "https://api.openai.com/v1", {
      api: "openai-responses",
      id: "m-cap",
      contextWindow: 400000,
      maxTokens: 128000,
    }),
  ]);
  const best = lookup("openai-completions", "vendor/m-cap");
  assert.ok(best !== undefined);
  assert.equal(describeEntry(best).contextWindow, 400000);
});

test("reasoningOffParam controls the wire reasoning parameter when reasoning is off", async () => {
  // Responses protocol: default omits reasoning, custom "none" sends reasoning.effort = "none".
  const w = wired();
  const omitted = await w.run({ protocol: "openai-responses", reasoning: "off", reasoningOffParam: "" });
  assert.equal(omitted.request?.body.reasoning, undefined);

  const explicitNone = await w.run({ protocol: "openai-responses", reasoning: "off", reasoningOffParam: "none" });
  assert.deepEqual(explicitNone.request?.body.reasoning, { effort: "none" });

  // Chat Completions protocol: custom "off" sends reasoning_effort = "off", omit leaves it absent.
  const ccOmit = await w.run({ protocol: "openai-completions", reasoning: "off", reasoningOffParam: "" });
  assert.equal(ccOmit.request?.body.reasoning_effort, undefined);

  const ccOff = await w.run({ protocol: "openai-completions", reasoning: "off", reasoningOffParam: "off" });
  assert.equal(ccOff.request?.body.reasoning_effort, "off");
});

test("parseRetryAfterMs and 429 responses propagate Retry-After milliseconds onto ModelError", async () => {
  assert.equal(parseRetryAfterMs("5"), 5000);
  assert.equal(parseRetryAfterMs("1.5"), 1500);
  assert.equal(parseRetryAfterMs("9999"), 120000);
  assert.equal(parseRetryAfterMs("Wed, 21 Oct 2026 07:28:10 GMT", Date.parse("Wed, 21 Oct 2026 07:28:00 GMT")), 10000);
  assert.equal(parseRetryAfterMs("not-a-date"), undefined);

  const w = wired(
    () =>
      new Response(JSON.stringify({ error: { message: "Too Many Requests" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "7" },
      }),
  );
  const { output } = await w.run({ protocol: "openai-completions" });
  assert.equal(output.outcome, "failed");
  assert.equal(output.error?.code, "model.rate_limited");
  assert.equal(output.error?.retryAfterMs, 7000);
});

test("Google Gemini streams via scoped fetch with fullUrl, Bearer auth, Retry-After, and restores globalThis.fetch", async () => {
  const beforeGlobalFetch = globalThis.fetch;
  const w = wired();
  const res = await w.run({
    protocol: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    modelId: "gemini-2.5-pro",
    reasoning: "low",
  });
  assert.equal(globalThis.fetch, beforeGlobalFetch);
  assert.equal(res.output.outcome, "completed");
  assert.deepEqual(res.output.blocks, [{ type: "text", text: "hello" }]);
  assert.equal(
    res.request?.url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
  );
  assert.equal(res.request?.headers["x-goog-api-key"], KEY);
  assert.equal(res.request?.headers.authorization, undefined);

  // Bearer mode switches Gemini from x-goog-api-key to Authorization: Bearer.
  const bearer = await w.run({
    protocol: "google-generative-ai",
    baseUrl: "https://relay.example.test/v1beta",
    modelId: "gemini-2.5-pro",
    authMode: "bearer",
  });
  assert.equal(bearer.output.outcome, "completed");
  assert.equal(bearer.request?.headers.authorization, `Bearer ${KEY}`);
  assert.equal(bearer.request?.headers["x-goog-api-key"], undefined);

  // Full URL mode sends verbatim URL and ensures `alt=sse` only when missing.
  const fullNoAlt = await w.run({
    protocol: "google-generative-ai",
    baseUrl: "https://gateway.example.test/gemini/custom?api-version=2026",
    fullUrl: true,
    modelId: "gemini-2.5-pro",
  });
  assert.equal(fullNoAlt.request?.url, "https://gateway.example.test/gemini/custom?api-version=2026&alt=sse");

  // Custom x-goog-api-key header without apiKey strips NO_KEY.
  const customHeader = await w.run({
    protocol: "google-generative-ai",
    baseUrl: "https://relay.example.test/v1beta",
    apiKey: undefined,
    headers: { "x-goog-api-key": "custom-google-key" },
  });
  assert.equal(customHeader.output.outcome, "completed");
  assert.equal(customHeader.request?.headers["x-goog-api-key"], "custom-google-key");

  // 429 on Gemini captures Retry-After and classifies properly.
  const rateLimited = wired(
    () =>
      new Response(
        JSON.stringify({ error: { code: 429, message: "Resource exhausted", status: "RESOURCE_EXHAUSTED" } }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "9" } },
      ),
  );
  const failed = await rateLimited.run({
    protocol: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    modelId: "gemini-2.5-pro",
  });
  assert.equal(failed.output.outcome, "failed");
  assert.equal(failed.output.error?.code, "model.rate_limited");
  assert.equal(failed.output.error?.retryAfterMs, 9000);
  assert.equal(globalThis.fetch, beforeGlobalFetch);
});

test("Google Gemini listRemoteModels parses /models?pageSize=1000 and filters generateContent", async () => {
  assert.equal(
    listUrl({ protocol: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/" }),
    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
  );
  const { fetch, requests } = fakeFetch(() =>
    Response.json({
      models: [
        {
          name: "models/gemini-2.5-pro",
          displayName: "Gemini 2.5 Pro",
          inputTokenLimit: 1048576,
          outputTokenLimit: 65536,
          supportedGenerationMethods: ["generateContent", "countTokens"],
        },
        {
          name: "models/text-embedding-004",
          displayName: "Text Embedding",
          supportedGenerationMethods: ["embedContent"],
        },
      ],
    }),
  );
  const adapter = createAdapter({ logger: quiet, fetch });
  const models = await adapter.listRemoteModels(
    endpoint({
      protocol: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    }),
    live(),
  );
  assert.deepEqual(models, [
    {
      modelId: "gemini-2.5-pro",
      name: "Gemini 2.5 Pro",
      contextWindow: 1048576,
      maxOutputTokens: 65536,
    },
  ]);
  assert.equal(requests[0]?.headers["x-goog-api-key"], KEY);
  assert.equal(requests[0]?.headers.authorization, undefined);

  // Bearer authMode sends Authorization: Bearer on list too.
  await adapter.listRemoteModels(
    endpoint({
      protocol: "google-generative-ai",
      baseUrl: "https://relay.example.test/v1beta",
      authMode: "bearer",
    }),
    live(),
  );
  assert.equal(requests[1]?.headers.authorization, `Bearer ${KEY}`);
  assert.equal(requests[1]?.headers["x-goog-api-key"], undefined);
});

test("Anthropic Bearer auth, cacheRetention=none, fullUrl rewrite, and protocol-isolated compat merging", async () => {
  const w = wired();

  // Anthropic Bearer + cacheRetention="none" + fullUrl.
  const ant = await w.run({
    protocol: "anthropic-messages",
    baseUrl: "https://corp.example.test/anthropic/custom?api-version=2025",
    fullUrl: true,
    authMode: "bearer",
    cacheRetention: "none",
  });
  assert.equal(ant.output.outcome, "completed");
  assert.equal(ant.request?.url, "https://corp.example.test/anthropic/custom?api-version=2025");
  assert.equal(ant.request?.headers.authorization, `Bearer ${KEY}`);
  assert.equal(ant.request?.headers["x-api-key"], undefined);
  assert.ok(!JSON.stringify(ant.request?.body).includes("cache_control"));

  // Anthropic listRemoteModels with authMode="bearer".
  const { fetch, requests } = fakeFetch(() => Response.json({ data: [{ id: "claude-sonnet-4-5" }] }));
  const listAdapter = createAdapter({ logger: quiet, fetch });
  await listAdapter.listRemoteModels(
    endpoint({ protocol: "anthropic-messages", baseUrl: "https://relay.example.test", authMode: "bearer" }),
    live(),
  );
  assert.equal(requests[0]?.headers.authorization, `Bearer ${KEY}`);
  assert.equal(requests[0]?.headers["x-api-key"], undefined);

  // OpenAI fullUrl verbatim rewrite (does not append /chat/completions or /responses).
  const ccFull = await w.run({
    protocol: "openai-completions",
    baseUrl: "https://azure.example.test/openai/deployments/gpt4/chat/completions?api-version=2025-01",
    fullUrl: true,
  });
  assert.equal(
    ccFull.request?.url,
    "https://azure.example.test/openai/deployments/gpt4/chat/completions?api-version=2025-01",
  );
  const respFull = await w.run({
    protocol: "openai-responses",
    baseUrl: "https://azure.example.test/openai/responses?api-version=2025-04",
    fullUrl: true,
  });
  assert.equal(respFull.request?.url, "https://azure.example.test/openai/responses?api-version=2025-04");

  // Protocol-isolated compat filtering (`supportsDeveloperRole` is shared across completions & responses in pi-ai 1.5.2).
  assert.deepEqual(
    filterCompatForProtocol(
      { supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens", customFlag: 1 },
      "openai-responses",
      "openai-completions",
    ),
    { supportsStore: false, supportsDeveloperRole: false, customFlag: 1 },
  );
  assert.deepEqual(
    filterCompatForProtocol(
      { supportsStore: false, supportsDeveloperRole: false, forceAdaptiveThinking: true },
      "anthropic-messages",
      "openai-completions",
    ),
    { forceAdaptiveThinking: true },
  );
  const crossModel = buildModel(
    makeCall({
      protocol: "anthropic-messages",
      providerProtocol: "openai-completions",
      compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
      modelCompat: { forceAdaptiveThinking: true },
    }),
    undefined,
  );
  assert.deepEqual(crossModel.compat, { forceAdaptiveThinking: true });
});

test("OpenAI-compatible /models parses supported_endpoint_types and owned_by even for custom model names", async () => {
  const { fetch } = fakeFetch(() =>
    Response.json({
      data: [
        {
          id: "my-custom-alias",
          owned_by: "anthropic",
          supported_endpoint_types: ["openai", "openai-response", "anthropic", "gemini", "unknown-future"],
        },
        {
          id: "corp-claude-proxy",
          owned_by: "Anthropic",
        },
        {
          id: "corp-gemini-proxy",
          owned_by: "google-vertex",
        },
        {
          id: "generic-llm",
          owned_by: "system",
        },
      ],
    }),
  );
  const adapter = createAdapter({ logger: quiet, fetch });
  const models = await adapter.listRemoteModels(
    endpoint({ protocol: "openai-completions", baseUrl: "https://relay.example.test/v1" }),
    live(),
  );
  assert.deepEqual(models, [
    {
      modelId: "my-custom-alias",
      protocols: ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"],
      ownedBy: "anthropic",
    },
    {
      modelId: "corp-claude-proxy",
      protocols: ["anthropic-messages"],
      ownedBy: "Anthropic",
    },
    {
      modelId: "corp-gemini-proxy",
      protocols: ["google-generative-ai"],
      ownedBy: "google-vertex",
    },
    {
      modelId: "generic-llm",
      ownedBy: "system",
    },
  ]);
});

test("all four protocols transmit tools, toolChoice, temperature, user images, tool calls and tool results", async () => {
  const { run } = wired();
  const sampleTools = [
    {
      name: "read",
      description: "Read a file from disk",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  ];
  const sampleImage = {
    type: "image" as const,
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  };
  const history: ModelMessage[] = [
    { role: "user", text: "inspect screenshot and read foo.ts", images: [sampleImage] },
    {
      role: "assistant",
      source: { providerId: PROVIDER, modelId: "other-model" },
      output: {
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "call_abc|fc_999", name: "read", arguments: { path: "foo.ts" } }],
      },
    },
    {
      role: "toolResult",
      toolCallId: "call_abc|fc_999",
      toolName: "read",
      content: [{ type: "text", text: "ENOENT: missing file" }],
      isError: true,
    },
  ];

  for (const protocol of PROTOCOLS) {
    const { output, request } = await run({
      protocol,
      input: ["text", "image"],
      tools: sampleTools,
      toolChoice: "auto",
      temperature: 0,
      messages: history,
    });
    assert.equal(output.outcome, "completed", protocol);
    const bodyStr = JSON.stringify(request?.body);
    assert.ok(bodyStr.includes('"read"'), `${protocol} should declare tool`);
    assert.ok(bodyStr.includes(sampleImage.data), `${protocol} should transmit user image`);
    if (protocol === "openai-completions" || protocol === "openai-responses") {
      assert.ok(bodyStr.includes("[Tool Error]"), `${protocol} should mark failed tool result`);
    }
    // Cross-model foreign origin causes pi-ai to strip `|fc_999` from Responses composite IDs when targeting other protocols.
    if (protocol === "anthropic-messages" || protocol === "openai-completions") {
      assert.ok(!bodyStr.includes("|fc_999"), `${protocol} should normalize foreign composite toolCallId`);
    }
  }
});

test("replay preserves Gemini thoughtSignature, empty signed text, OpenAI namespace, and Anthropic prefixFingerprint", () => {
  const geminiCall = makeCall({ protocol: "google-generative-ai", modelId: "gemini-2.5-pro" });
  const geminiOut: AssistantOutput = {
    outcome: "completed",
    blocks: [
      { type: "text", text: "" },
      { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } },
    ],
    replay: {
      adapter: ADAPTER_ID,
      version: 1,
      data: {
        protocol: "google-generative-ai",
        baseUrl: BASE,
        blocks: [
          { type: "text", signature: "gem-empty-text-sig" },
          { type: "toolCall", thoughtSignature: "gem-tc-sig", namespace: "fs" },
        ],
      },
    },
  };
  const sameModelCtx = buildContext(
    {
      ...geminiCall,
      request: {
        ...geminiCall.request,
        messages: [
          { role: "user", text: "go" },
          { role: "assistant", output: geminiOut, source: { providerId: PROVIDER, modelId: "gemini-2.5-pro" } },
        ],
      },
    },
    buildModel(geminiCall, undefined),
    quiet,
  );
  const assistantMsg = sameModelCtx.messages[1];
  assert.ok(assistantMsg !== undefined && assistantMsg.role === "assistant");
  assert.equal(assistantMsg.api, "google-generative-ai");
  assert.equal(assistantMsg.content.length, 2);
  assert.deepEqual(assistantMsg.content[0], { type: "text", text: "", textSignature: "gem-empty-text-sig" });
  assert.deepEqual(assistantMsg.content[1], {
    type: "toolCall",
    id: "call_1",
    name: "read",
    arguments: { path: "a.ts" },
    thoughtSignature: "gem-tc-sig",
    namespace: "fs",
  });

  // Cross-model switches origin to `sokami-foreign` and drops signatures.
  const crossCall = makeCall({ protocol: "anthropic-messages", modelId: "claude-sonnet" });
  const crossCtx = buildContext(
    {
      ...crossCall,
      request: {
        ...crossCall.request,
        messages: [
          { role: "user", text: "go" },
          { role: "assistant", output: geminiOut, source: { providerId: PROVIDER, modelId: "gemini-2.5-pro" } },
        ],
      },
    },
    buildModel(crossCall, undefined),
    quiet,
  );
  const crossAssistant = crossCtx.messages[1];
  assert.ok(crossAssistant !== undefined && crossAssistant.role === "assistant");
  assert.equal(crossAssistant.api, "sokami-foreign");
  assert.equal(crossAssistant.content.length, 1);
  assert.deepEqual(crossAssistant.content[0], {
    type: "toolCall",
    id: "call_1",
    name: "read",
    arguments: { path: "a.ts" },
  });

  // Anthropic prefixFingerprint distinguishes tool calls, tool results, and user images.
  const fp1 = prefixFingerprint("sys", [
    { role: "user", text: "hi" },
    { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false },
  ]);
  const fp2 = prefixFingerprint("sys", [
    { role: "user", text: "hi" },
    { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: true },
  ]);
  assert.notEqual(fp1, fp2);
});

test("malformed toolCall argumentsError is preserved on ToolCallBlock", async () => {
  const tc = {
    type: "toolCall" as const,
    id: "call_bad",
    name: "edit",
    arguments: {},
    argumentsError: "Unexpected end of JSON input",
  };
  const partial = piMessage({ content: [tc], stopReason: "toolUse" });
  const events = await collect(
    scripted([
      { type: "start", partial: piMessage() },
      { type: "toolcall_start", contentIndex: 0, partial },
      { type: "toolcall_delta", contentIndex: 0, delta: '{"path":', partial },
      { type: "toolcall_end", contentIndex: 0, toolCall: tc, partial },
      { type: "done", reason: "toolUse", message: partial },
    ]).stream(makeCall(), live()),
  );
  assert.ok(events.some((e) => e.type === "toolcall.start" && e.id === "call_bad" && e.name === "edit"));
  assert.ok(events.some((e) => e.type === "toolcall.delta" && e.delta === '{"path":'));
  const output = endOf(events);
  assert.equal(output.outcome, "completed");
  assert.deepEqual(output.blocks, [
    { type: "toolCall", id: "call_bad", name: "edit", arguments: {}, argumentsError: "Unexpected end of JSON input" },
  ]);
});

test("Slice 1 regressions: Gemini 2.5 Pro off omits thinkingConfig, known catalog models keep off undefined, DeepSeek supplemental specs resolve, prefixFingerprint ignores tool changes, and Gemini 3 downgrades foreign tool calls", () => {
  // 1. Gemini 2.5 Pro mandatory thinking must omit thinkingConfig when reasoning === "off" (no thinkingBudget: 0 400).
  const g25 = buildModel(
    makeCall({
      protocol: "google-generative-ai",
      modelId: "gemini-2.5-pro",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      reasoning: "off",
      levels: ["low", "medium", "high"],
    }),
    undefined,
  );
  assert.equal(g25.reasoning, false);

  // 2. Known catalogue entry with `thinkingLevelMap.off === undefined` preserves `undefined` (not overwritten to `null`).
  const claudeEntry = entry("anthropic", "https://api.anthropic.com", {
    id: "claude-sonnet-4-6",
    thinkingLevelMap: { max: "max" },
  });
  const claudeDesc = buildModel(
    makeCall({
      protocol: "anthropic-messages",
      modelId: "claude-sonnet-4-6",
      baseUrl: "https://api.anthropic.com",
      reasoning: "off",
      levels: ["low", "high", "max"],
    }),
    { entry: claudeEntry, kind: "host" },
  );
  assert.equal(claudeDesc.thinkingLevelMap?.off, undefined);

  // 3. Supplemental DeepSeek catalogue entries supply deepseek-reasoner & deepseek-chat.
  const catalog = readCatalog();
  assert.ok(catalog.has("openai-completions\ndeepseek-chat"));
  assert.ok(catalog.has("openai-completions\ndeepseek-reasoner"));
  const dsReasoner = catalog.get("openai-completions\ndeepseek-reasoner")?.[0];
  assert.equal(dsReasoner?.maxTokens, 65536);

  // 4. Adding dynamic tools does not invalidate Anthropic signed thinking replay (`prefixFingerprint` excludes `tools`).
  const baseUser: ModelMessage = { role: "user", text: "hi" };
  const baseAsst: ModelMessage = {
    role: "assistant",
    source: { providerId: PROVIDER, modelId: "claude-sonnet-4-6" },
    output: {
      outcome: "completed",
      blocks: [
        { type: "thinking", text: "plan" },
        { type: "text", text: "ok" },
      ],
      replay: {
        adapter: ADAPTER_ID,
        version: 1,
        data: {
          protocol: "anthropic-messages",
          baseUrl: "https://api.anthropic.com",
          prefix: prefixFingerprint("be brief", [baseUser]),
          blocks: [{ type: "thinking", signature: "sig_tool_stable" }, { type: "text" }],
        },
      },
    },
  };
  const extraToolCall = makeCall({
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    modelId: "claude-sonnet-4-6",
    messages: [baseUser, baseAsst, { role: "user", text: "next" }],
    tools: [{ name: "mcp_extra", description: "Dynamic tool", parameters: { type: "object" } }],
  });
  const extraToolCtx = buildContext(extraToolCall, buildModel(extraToolCall, undefined), quiet);
  assert.equal(extraToolCtx.messages[1]?.role, "assistant");
  if (extraToolCtx.messages[1]?.role === "assistant") {
    assert.ok(
      extraToolCtx.messages[1].content.some((b) => b.type === "thinking" && b.thinkingSignature === "sig_tool_stable"),
    );
  }

  // 5. Cross-model switch to Gemini 3+ downgrades foreign toolCall + toolResult into plain text (no missing thought_signature 400).
  const g3Call = makeCall({
    protocol: "google-generative-ai",
    modelId: "gemini-3.1-pro-preview",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    messages: [
      { role: "user", text: "inspect" },
      {
        role: "assistant",
        source: { providerId: PROVIDER, modelId: "claude-sonnet-4-6" },
        output: {
          outcome: "completed",
          blocks: [{ type: "toolCall", id: "call_foreign_1", name: "read", arguments: { path: "a.ts" } }],
        },
      },
      {
        role: "toolResult",
        toolCallId: "call_foreign_1",
        toolName: "read",
        content: [{ type: "text", text: "L1: hello" }],
        isError: false,
      },
    ],
  });
  const g3Desc = buildModel(g3Call, undefined);
  const g3Ctx = buildContext(g3Call, g3Desc, { warn() {} });
  assert.equal(g3Ctx.messages.length, 3);
  const assistantMsg = g3Ctx.messages[1];
  assert.equal(assistantMsg?.role, "assistant");
  assert.ok(assistantMsg?.role === "assistant" && assistantMsg.content.every((b) => b.type === "text"));
  const resultMsg = g3Ctx.messages[2];
  assert.equal(resultMsg?.role, "user");
});

test("prompt cache key routing, Anthropic metadata.user_id, xAI header, OpenRouter compat defaults, Qwen payload, and beta merging", async () => {
  // 1. cacheKey maps to options.sessionId + Anthropic metadata.user_id, and respects promptCache: false & sendMetadataUserId: false.
  const antCall = makeCall({
    protocol: "anthropic-messages",
    modelId: "claude-sonnet-4-6",
    baseUrl: "https://relay.example.com/v1",
    headers: { "anthropic-beta": "custom-beta-1, custom-beta-2" },
    cacheKey: "ses_root_abc123",
  });
  const antOpts = buildOptions(antCall, live(), undefined);
  assert.equal(antOpts.sessionId, "ses_root_abc123");
  assert.deepEqual(antOpts.metadata, { user_id: deriveAnthropicUserId("ses_root_abc123") });
  assert.equal((antOpts.headers as Record<string, string>)["anthropic-beta"], undefined);

  const antOptOut = buildOptions(
    makeCall({
      protocol: "anthropic-messages",
      modelId: "claude-sonnet-4-6",
      baseUrl: "https://relay.example.com/v1",
      compat: { sendMetadataUserId: false },
      cacheKey: "ses_root_abc123",
    }),
    live(),
    undefined,
  );
  assert.equal(antOptOut.sessionId, "ses_root_abc123");
  assert.equal(antOptOut.metadata, undefined);

  const disabledOpts = buildOptions(
    makeCall({
      protocol: "openai-responses",
      modelId: "gpt-5.4",
      baseUrl: "https://api.openai.com/v1",
      cacheRetention: "none",
      cacheKey: "ses_root_abc123",
    }),
    live(),
    undefined,
  );
  assert.equal(disabledOpts.cacheRetention, "none");
  assert.equal(disabledOpts.sessionId, undefined);

  // 2. xAI attaches x-grok-conv-id unless already supplied by user headers.
  const xaiOpts = buildOptions(
    makeCall({
      protocol: "openai-responses",
      modelId: "grok-4.5",
      baseUrl: "https://api.x.ai/v1",
      cacheKey: "ses_xai_1",
    }),
    live(),
    undefined,
  );
  assert.equal((xaiOpts.headers as Record<string, string>)["x-grok-conv-id"], "ses_xai_1");

  // 3. OpenRouter host-aware compat defaults: anthropic/* gets cacheControlFormat, gemini stays clean, qwen gets onPayload.
  const orClaude = buildModel(
    makeCall({
      protocol: "openai-completions",
      modelId: "anthropic/claude-sonnet-4-6",
      baseUrl: "https://openrouter.ai/api/v1",
    }),
    undefined,
  );
  assert.equal((orClaude.compat as Record<string, unknown>)?.cacheControlFormat, "anthropic");
  assert.equal((orClaude.compat as Record<string, unknown>)?.sessionAffinityFormat, "openrouter");
  assert.equal((orClaude.compat as Record<string, unknown>)?.sendSessionAffinityHeaders, true);

  const orGemini = buildModel(
    makeCall({
      protocol: "openai-completions",
      modelId: "google/gemini-3.1-pro-preview",
      baseUrl: "https://openrouter.ai/api/v1",
    }),
    undefined,
  );
  assert.equal((orGemini.compat as Record<string, unknown>)?.cacheControlFormat, undefined);

  const orQwenCall = makeCall({
    protocol: "openai-completions",
    modelId: "qwen/qwen3-coder",
    baseUrl: "https://openrouter.ai/api/v1",
  });
  const orQwenOpts = buildOptions(orQwenCall, live(), undefined);
  assert.equal(typeof orQwenOpts.onPayload, "function");
  const patched = applyQwenCacheControl({
    tools: [{ type: "function", function: { name: "read" } }],
    messages: [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "first" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "second" },
    ],
  }) as { tools: Array<Record<string, unknown>>; messages: Array<{ role: string; content: unknown }> };
  assert.equal(patched.tools[0]?.cache_control, undefined);
  assert.deepEqual(patched.messages[0]?.content, [
    { type: "text", text: "You are helpful.", cache_control: { type: "ephemeral" } },
  ]);
  assert.equal(patched.messages[1]?.content, "first");
  assert.deepEqual(patched.messages[3]?.content, [
    { type: "text", text: "second", cache_control: { type: "ephemeral" } },
  ]);

  // 4. anthropic-beta stripping & deduplicated merge (preserves explicit empty suppression).
  assert.equal(
    mergeAnthropicBetaHeader("interleaved-thinking-2025-05-14, custom-beta-1", [
      "custom-beta-1",
      "extended-cache-ttl-2025-04-11",
    ]),
    "interleaved-thinking-2025-05-14,custom-beta-1,extended-cache-ttl-2025-04-11",
  );
  assert.equal(stripCustomAnthropicBetaHeader({ "Anthropic-Beta": "   " }).suppressAll, true);

  // 5. filterCompatForProtocol knows modern pi-ai@1.5.2 caching keys.
  const filtered = filterCompatForProtocol(
    {
      cacheControlFormat: "anthropic",
      promptCacheKeyMode: "enabled",
      supportsLongCacheRetention: false,
      supportsAdditionalTools: true,
    },
    "anthropic-messages",
    "openai-completions",
  );
  assert.deepEqual(filtered, { supportsLongCacheRetention: false });

  // 6. Negative usage.input from google-generative-ai is clamped to 0.
  let seenBetaHeader: string | null = null;
  const mockAdapter = createAdapter({
    logger: quiet,
    fetch: async (_input, init) => {
      seenBetaHeader = new Headers(init?.headers).get("anthropic-beta");
      return new Response("", { status: 200 });
    },
    apis: {
      "google-generative-ai": {
        streamSimple: () => {
          const s = createAssistantMessageEventStream();
          const msg = piMessage({
            content: [{ type: "text", text: "hi" }],
            usage: {
              input: -42,
              output: 5,
              cacheRead: 500,
              cacheWrite: 0,
              totalTokens: 505,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          });
          s.push({ type: "start", partial: msg });
          s.push({ type: "text_end", contentIndex: 0, content: "hi", partial: msg });
          s.push({ type: "done", reason: "stop", message: msg });
          return s;
        },
      },
      "anthropic-messages": {
        streamSimple: (_model, _ctx, opts) => {
          const s = createAssistantMessageEventStream();
          void opts
            ?.fetch?.("https://api.anthropic.com/v1/messages", {
              method: "POST",
              headers: { "anthropic-beta": "interleaved-thinking-2025-05-14" },
              body: JSON.stringify({
                system: [{ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "1h" } }],
              }),
            })
            .then(() => {
              const msg = piMessage({ content: [{ type: "text", text: "ok" }] });
              s.push({ type: "start", partial: msg });
              s.push({ type: "text_end", contentIndex: 0, content: "ok", partial: msg });
              s.push({ type: "done", reason: "stop", message: msg });
            });
          return s;
        },
      },
    },
  });
  const gEnd = endOf(
    await collect(
      mockAdapter.stream(makeCall({ protocol: "google-generative-ai", modelId: "gemini-2.5-pro" }), live()),
    ),
  );
  assert.equal(gEnd.usage?.inputTokens, 0);
  assert.equal(gEnd.usage?.cacheReadTokens, 500);

  await collect(mockAdapter.stream(antCall, live()));
  assert.equal(
    seenBetaHeader,
    "interleaved-thinking-2025-05-14,custom-beta-1,custom-beta-2,extended-cache-ttl-2025-04-11",
  );

  // 7. Anthropic dual system breakpoints split global + project segments unless message-threads is active.
  const dual = applyAnthropicDualSystemBreakpoints(
    { system: [{ type: "text", text: "global\n\nproj", cache_control: { type: "ephemeral" } }] },
    ["global", "proj"],
  ) as { system: Array<{ type: string; text: string; cache_control?: unknown }> };
  assert.deepEqual(dual.system, [
    { type: "text", text: "global", cache_control: { type: "ephemeral" } },
    { type: "text", text: "proj", cache_control: { type: "ephemeral" } },
  ]);
  assert.equal(
    applyAnthropicDualSystemBreakpoints(
      {
        thread: { type: "create" },
        system: [{ type: "text", text: "global\n\nproj", cache_control: { type: "ephemeral" } }],
      },
      ["global", "proj"],
    ),
    undefined,
  );

  // 8. F-P1-86: Anthropic static bootstrap breakpoint caches the last static bootstrap user block (4/4 total),
  //    leaves volatile `environment`/`permission-mode` outside the prefix, and skips when message-threads caps at 3.
  const payloadWithBootstrap = {
    tools: [{ name: "read", cache_control: { type: "ephemeral" } }],
    system: [{ type: "text", text: "base system", cache_control: { type: "ephemeral" } }],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: '<system-reminder source="project-rules">\nAGENTS.md\n</system-reminder>' },
          { type: "text", text: '<system-reminder source="skills-catalog">\nSkills\n</system-reminder>' },
          { type: "text", text: '<system-reminder source="environment-shell">\npwsh\n</system-reminder>' },
          { type: "text", text: '<system-reminder source="environment">\nDate: today\n</system-reminder>' },
          { type: "text", text: "Hello", cache_control: { type: "ephemeral" } },
        ],
      },
    ],
  };
  assert.equal(countAnthropicCacheBreakpoints(payloadWithBootstrap), 3);
  const withBootstrap = applyAnthropicStaticBootstrapBreakpoint(payloadWithBootstrap) as {
    messages: Array<{ content: Array<{ text: string; cache_control?: unknown }> }>;
  };
  assert.ok(withBootstrap !== undefined);
  assert.equal(countAnthropicCacheBreakpoints(withBootstrap), 4);
  assert.deepEqual(withBootstrap.messages[0]?.content[2]?.cache_control, { type: "ephemeral" });
  assert.equal(withBootstrap.messages[0]?.content[3]?.cache_control, undefined);
  // Once at 4/4, dual-system splitting MUST NOT add a 5th breakpoint!
  assert.equal(applyAnthropicDualSystemBreakpoints(withBootstrap, ["global", "proj"]), undefined);
  // When message-threads-2026-08-12 beta is active (cap = 3), skip adding a 4th breakpoint!
  assert.equal(
    applyAnthropicStaticBootstrapBreakpoint({
      ...payloadWithBootstrap,
      betas: ["message-threads-2026-08-12"],
    }),
    undefined,
  );
});

test("long cache retention whitelist, monotonic Anthropic TTL, Responses function_call status, and native incremental toolTimeline", () => {
  // 1. Whitelist allows audited hosts and blocks arbitrary third-party endpoints unless explicitly opted in.
  assert.equal(
    isWhitelistedLongCacheHost("anthropic-messages", "https://api.anthropic.com", "claude-sonnet-4-6"),
    true,
  );
  assert.equal(isWhitelistedLongCacheHost("openai-responses", "https://api.openai.com/v1", "gpt-5.4"), true);
  assert.equal(
    isWhitelistedLongCacheHost("anthropic-messages", "https://openrouter.ai/api/v1", "anthropic/claude-sonnet-4-6"),
    true,
  );
  assert.equal(
    isWhitelistedLongCacheHost("openai-completions", "https://openrouter.ai/api/v1", "anthropic/claude-sonnet-4-6"),
    false,
  );
  assert.equal(
    isWhitelistedLongCacheHost("openai-completions", "https://openrouter.ai/api/v1", "google/gemini-2.5-pro"),
    false,
  );
  assert.equal(isWhitelistedLongCacheHost("openai-completions", "https://api.deepseek.com/v1", "deepseek-chat"), false);

  const deepseekLongCall = makeCall({
    protocol: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    modelId: "deepseek-chat",
    cacheRetention: "long",
  });
  const deepseekModel = buildModel(deepseekLongCall, undefined);
  assert.equal((deepseekModel.compat as Record<string, unknown> | undefined)?.supportsLongCacheRetention, false);
  assert.equal(buildOptions(deepseekLongCall, live(), undefined).cacheRetention, "short");

  const deepseekOptIn = makeCall({
    protocol: "openai-completions",
    baseUrl: "https://relay.example.com/v1",
    modelId: "claude-sonnet-4-6",
    cacheRetention: "long",
    compat: { supportsLongCacheRetention: true },
  });
  assert.equal(buildOptions(deepseekOptIn, live(), undefined).cacheRetention, "long");

  const anthropicLong = makeCall({
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    modelId: "claude-sonnet-4-6",
    cacheRetention: "long",
  });
  assert.equal(buildOptions(anthropicLong, live(), undefined).cacheRetention, "long");

  // 2. Monotonic TTL strips 1h after any 5m/bare ephemeral breakpoint across tools -> system -> messages.
  const fixed = enforceAnthropicMonotonicTtl({
    tools: [{ name: "read", cache_control: { type: "ephemeral" } }],
    system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral", ttl: "1h" } }] },
    ],
  }) as {
    system: Array<{ cache_control: Record<string, unknown> }>;
    messages: Array<{ content: Array<{ cache_control: Record<string, unknown> }> }>;
  };
  assert.deepEqual(fixed.system[0]?.cache_control, { type: "ephemeral" });
  assert.deepEqual(fixed.messages[0]?.content[0]?.cache_control, { type: "ephemeral" });
  assert.equal(
    enforceAnthropicMonotonicTtl({
      tools: [{ name: "read", cache_control: { type: "ephemeral", ttl: "1h" } }],
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
    }),
    undefined,
  );

  // 3. Responses payload guard stamps status: "completed" on replayed function_call items without mutating other items.
  const patched = ensureResponsesFunctionCallStatus({
    input: [
      { type: "message", role: "user", content: "hi" },
      { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
      { type: "function_call", call_id: "c2", name: "write", arguments: "{}", status: "incomplete" },
    ],
  }) as { input: Array<Record<string, unknown>> };
  assert.equal(patched.input[1]?.status, "completed");
  assert.equal(patched.input[2]?.status, "incomplete");
  assert.equal(ensureResponsesFunctionCallStatus({ input: [{ type: "message", role: "user" }] }), undefined);

  // 4. Native toolTimeline emits inline system delta messages when compat enables mid-convo tool changes,
  //    keeping earlier Anthropic thinking blocks intact (`prefixFingerprint` ignores dynamic tool declarations).
  const readTool = { name: "read", description: "Read file", parameters: { type: "object" } };
  const mcpTool = { name: "mcp_search", description: "Search docs", parameters: { type: "object" } };
  const user0: ModelMessage = { role: "user", text: "step 1" };
  const step1Prefix = prefixFingerprint("be brief", [user0]);
  const asst0: ModelMessage = {
    role: "assistant",
    source: { providerId: PROVIDER, modelId: "claude-sonnet-4-6" },
    output: {
      outcome: "completed",
      blocks: [
        { type: "thinking", text: "deep thought" },
        { type: "text", text: "calling soon" },
      ],
      replay: {
        adapter: ADAPTER_ID,
        version: 1,
        data: {
          protocol: "anthropic-messages",
          baseUrl: "https://api.anthropic.com",
          prefix: step1Prefix,
          blocks: [{ type: "thinking", signature: "sig_abc" }, { type: "text" }],
        },
      },
    },
  };
  const user1: ModelMessage = { role: "user", text: "step 2 after load" };
  const deltaCall = makeCall({
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    modelId: "claude-sonnet-4-6",
    compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
    messages: [user0, asst0, user1],
    tools: [readTool, mcpTool],
    toolTimeline: [
      { beforeMessageIndex: 0, tools: [readTool] },
      { beforeMessageIndex: 2, tools: [readTool, mcpTool] },
    ],
  });
  const ctx = buildContext(deltaCall, buildModel(deltaCall, undefined), quiet);
  assert.deepEqual(
    ctx.tools?.map((t) => t.name),
    ["read"],
  );
  assert.equal(ctx.messages.length, 4);
  assert.equal(ctx.messages[1]?.role, "assistant");
  if (ctx.messages[1]?.role === "assistant") {
    assert.ok(ctx.messages[1].content.some((b) => b.type === "thinking" && b.thinkingSignature === "sig_abc"));
  }
  const deltaMsg = ctx.messages[2];
  assert.equal(deltaMsg?.role, "system");
  if (deltaMsg?.role === "system") {
    assert.deepEqual(
      deltaMsg.toolsAdded?.map((t) => t.name),
      ["mcp_search"],
    );
    assert.equal(deltaMsg.toolsRemoved, undefined);
  }
});

test("native Gemini 3+ toolCall clears stale downgradedForeignToolCallIds on colliding call ID", () => {
  const user0: ModelMessage = { role: "user", text: "first" };
  const foreignAssistant: ModelMessage = {
    role: "assistant",
    source: { providerId: PROVIDER, modelId: "gpt-5" },
    output: {
      outcome: "completed",
      blocks: [{ type: "toolCall", id: "call_0", name: "list", arguments: {} }],
    },
  };
  const user1: ModelMessage = { role: "user", text: "second" };
  const nativePrefix = prefixFingerprint("be brief", [user0, foreignAssistant, user1]);
  const nativeGeminiAssistant: ModelMessage = {
    role: "assistant",
    source: { providerId: PROVIDER, modelId: "gemini-3-pro" },
    output: {
      outcome: "completed",
      blocks: [{ type: "toolCall", id: "call_0", name: "list", arguments: {} }],
      replay: {
        adapter: ADAPTER_ID,
        version: 1,
        data: {
          protocol: "google-generative-ai",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          prefix: nativePrefix,
          blocks: [{ type: "toolCall", thoughtSignature: "sig-xyz" }],
        },
      },
    },
  };
  const nativeResult: ModelMessage = {
    role: "toolResult",
    toolCallId: "call_0",
    toolName: "list",
    isError: false,
    content: [{ type: "text", text: "file1.ts" }],
  };
  const call = makeCall({
    protocol: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    modelId: "gemini-3-pro",
    messages: [user0, foreignAssistant, user1, nativeGeminiAssistant, nativeResult],
  });
  const ctx = buildContext(call, buildModel(call, undefined), quiet);
  const last = ctx.messages.at(-1);
  assert.equal(last?.role, "toolResult");
  if (last?.role === "toolResult") {
    assert.equal(last.toolCallId, "call_0");
  }
});

test("cacheWarming skips non-adaptive Anthropic budget thinking and wraps replayable requests with maxTokens=1", async () => {
  const seenOptions: Array<{
    maxTokens: number | undefined;
    disableContinuation: boolean | undefined;
    maxRetries: number | undefined;
  }> = [];
  const adapter = createAdapter({
    logger: quiet,
    fetch: () => Promise.reject(new Error("unexpected network fetch")),
    apis: {
      "anthropic-messages": {
        streamSimple: (_model, _context, options) => {
          seenOptions.push({
            maxTokens: options?.maxTokens,
            disableContinuation: (options as { disableContinuation?: boolean } | undefined)?.disableContinuation,
            maxRetries: options?.maxRetries,
          });
          const s = createAssistantMessageEventStream();
          const msg = fauxAssistantMessage([], { stopReason: "length" });
          msg.usage.cacheRead = 25_000;
          msg.usage.output = 1;
          queueMicrotask(() => {
            s.push({ type: "start", partial: msg });
            s.push({ type: "done", reason: "length", message: msg });
          });
          return s;
        },
      },
    },
  });

  // Non-adaptive budget thinking -> skipped without hitting streamSimple!
  const skipped = endOf(
    await collect(
      adapter.stream(
        makeCall({
          protocol: "anthropic-messages",
          modelId: "claude-sonnet-4-5",
          reasoning: "high",
          cacheWarming: true,
        }),
        live(),
      ),
    ),
  );
  assert.equal(skipped.outcome, "completed");
  assert.equal(skipped.usage, undefined);
  assert.equal(seenOptions.length, 0);

  // Adaptive thinking -> sends 1-token non-continuing ping and preserves usage even with empty text.
  const warmed = endOf(
    await collect(
      adapter.stream(
        makeCall({
          protocol: "anthropic-messages",
          modelId: "claude-opus-4-6",
          reasoning: "high",
          compat: { forceAdaptiveThinking: true },
          cacheWarming: true,
        }),
        live(),
      ),
    ),
  );
  assert.equal(warmed.outcome, "truncated");
  assert.equal(warmed.usage?.cacheReadTokens, 25_000);
  assert.deepEqual(seenOptions, [{ maxTokens: 1, disableContinuation: true, maxRetries: 0 }]);
});

test("F-P1-17: cached image hashing stays O(N) across turns and protects open tool-loop signed thinking from prefix drift", () => {
  const bigImg = { type: "image" as const, mimeType: "image/png", data: "A".repeat(400_000) };
  const userWithImg: ModelMessage = { role: "user", text: "inspect screenshot", images: [bigImg] };
  const openToolAssistant: ModelMessage = {
    role: "assistant",
    source: { providerId: PROVIDER, modelId: "claude-sonnet-4-6" },
    output: {
      blocks: [
        { type: "thinking", text: "Need to run tool" },
        { type: "toolCall", id: "toolu_01", name: "read", arguments: { path: "a.ts" } },
      ],
      outcome: "completed",
      replay: {
        adapter: ADAPTER_ID,
        version: 1,
        data: {
          protocol: "anthropic-messages",
          baseUrl: BASE,
          prefix: prefixFingerprint("original system prompt", [userWithImg]),
          blocks: [{ type: "thinking", signature: "sig_open_tool" }, { type: "toolCall" }],
        },
      },
    },
  };
  const toolResult: ModelMessage = {
    role: "toolResult",
    toolCallId: "toolu_01",
    toolName: "read",
    content: [{ type: "text", text: "file body" }],
    isError: false,
  };

  // Even if `system` drifted slightly during an active open tool-use loop, the signed thinking block MUST stay
  // on the open tool_use assistant message (stripping it causes mandatory Anthropic HTTP 400).
  const driftedCall = makeCall({
    protocol: "anthropic-messages",
    modelId: "claude-sonnet-4-6",
    system: "drifted system prompt",
    messages: [userWithImg, openToolAssistant, toolResult],
  });
  const desc = buildModel(driftedCall, undefined);
  const ctx = buildContext(driftedCall, desc, { warn() {} });
  const assistantMsg = ctx.messages[1];
  assert.equal(assistantMsg?.role, "assistant");
  if (assistantMsg?.role === "assistant") {
    assert.equal(assistantMsg.content[0]?.type, "thinking");
    if (assistantMsg.content[0]?.type === "thinking") {
      assert.equal(assistantMsg.content[0].thinkingSignature, "sig_open_tool");
    }
  }

  // Repeated prefixFingerprint / buildContext calls over large images must hit the cache cleanly (well under 50ms).
  const t0 = performance.now();
  for (let i = 0; i < 50; i += 1) {
    prefixFingerprint("sys", [userWithImg]);
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 250, `expected cached image prefixFingerprint to be fast, got ${elapsed.toFixed(1)}ms`);
});
