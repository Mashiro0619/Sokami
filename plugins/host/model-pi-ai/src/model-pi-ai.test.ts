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
  ModelMessage,
  ModelProtocol,
  ModelStreamEvent,
  ReasoningLevel,
} from "@sokami/host-models/protocol";
import { createAdapter, type ProtocolApi } from "./adapter.ts";
import {
  baseCompat,
  type CatalogEntry,
  createCatalogLookup,
  describeFromCatalog,
  FALLBACK_COMPAT_KEY,
  MODEL_INTRINSIC_COMPAT_KEYS,
  nativeLevel,
  readCatalog,
} from "./catalog.ts";
import { classifyError } from "./classify.ts";
import * as plugin from "./index.ts";
import { listUrl, RAW_BODY_MAX_LENGTH } from "./list.ts";
import { ADAPTER_ID, prefixFingerprint, readReplay } from "./replay.ts";
import { buildContext, buildModel, NO_KEY } from "./request.ts";
import { fixtureResponse } from "./sse-fixtures.ts";
import { createFauxAdapter } from "./testing.ts";

const PROVIDER = newId("mpr");
const KEY = "sk-test-0123456789abcdef";
const BASE = "https://relay.example.test/v1";
const PROTOCOLS: readonly ModelProtocol[] = ["openai-completions", "openai-responses", "anthropic-messages"];
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const quiet = { warn: () => {} };

interface CallOptions {
  protocol?: ModelProtocol;
  baseUrl?: string;
  apiKey?: string | undefined;
  headers?: Record<string, string>;
  compat?: JsonObject | null;
  modelId?: string;
  maxOutputTokens?: number;
  levels?: AdapterCall["model"]["reasoningLevels"];
  system?: string;
  messages?: ModelMessage[];
  reasoning?: ReasoningLevel;
}

function makeCall(options: CallOptions = {}): AdapterCall {
  return {
    endpoint: {
      providerId: PROVIDER,
      protocol: options.protocol ?? "anthropic-messages",
      baseUrl: options.baseUrl ?? BASE,
      apiKey: "apiKey" in options ? options.apiKey : KEY,
      headers: options.headers ?? {},
      compat: options.compat ?? null,
    },
    model: {
      modelId: options.modelId ?? "m-test",
      contextWindow: 200000,
      maxOutputTokens: options.maxOutputTokens ?? 8192,
      reasoningLevels: options.levels ?? [...LEVELS],
      input: ["text"],
    },
    request: {
      system: options.system ?? "be brief",
      messages: options.messages ?? [{ role: "user", text: "hi" }],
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
    apis: { "openai-completions": api, "openai-responses": api, "anthropic-messages": api },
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
    ends.map((event) => [event.index, event.block.type, event.block.text]),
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
  assert.ok(block !== undefined && block.text.length > 0 && block.text.length < long.length);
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

test("a tool call, an end without text and a cut-off reply", async () => {
  const { adapter, faux } = createFauxAdapter(quiet);
  faux.setResponses([
    fauxAssistantMessage([fauxText("calling"), fauxToolCall("read", { path: "a" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxThinking("only thinking")]),
    fauxAssistantMessage("   "),
    fauxAssistantMessage("cut", { stopReason: "length" }),
  ]);
  const tool = endOf(await collect(adapter.stream(makeCall(), live())));
  assert.equal(tool.error?.code, "model.unknown");
  assert.deepEqual(tool.blocks, [{ type: "text", text: "calling" }]);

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

  // An empty system prompt is left out of all three.
  for (const protocol of PROTOCOLS) {
    const { request } = await run({ protocol, system: "" });
    assert.ok(!JSON.stringify(request?.body).includes("developer"), protocol);
    assert.ok(!("system" in (request?.body ?? {})), protocol);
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
  assert.deepEqual(models.adapters[0]?.protocols, ["openai-completions", "openai-responses", "anthropic-messages"]);
  await fiber.dispose();
  assert.equal(models.adapters.length, 0);
  await ctx.fiber.dispose();
});
