// Tests for the Host plugin `models`: the real `storage` on a database in a temporary directory; fake credentials,
// settings, rpc and adapters.

import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import {
  type CredentialId,
  type ModelId,
  type ModelProviderId,
  newId,
  readLogArgs,
  SokamiError,
} from "@sokami/contracts";
import * as storage from "@sokami/host-storage";
import type { AdapterCall, AdapterEndpoint, ModelAdapter } from "./adapter.ts";
import * as models from "./index.ts";
import type { AssistantOutput, ModelProvider, ModelStreamEvent } from "./protocol.ts";
import type { ModelService } from "./service.ts";

interface Method {
  params: { safeParse(raw: unknown): { success: boolean; data?: unknown } };
  handler(params: unknown, call: { connection: string; signal: AbortSignal }): unknown;
}

class FakePlatform extends Service {
  private readonly data: string;
  constructor(ctx: Context, data: string) {
    super(ctx, "platform");
    this.data = data;
  }
  paths(): { data: string; credentials: string; logs: string } {
    return { data: this.data, credentials: join(this.data, "..", "credentials"), logs: join(this.data, "..", "logs") };
  }
}

class FakeRpc extends Service {
  readonly methods = new Map<string, Method>();
  readonly trace: unknown[];
  constructor(ctx: Context, trace: unknown[]) {
    super(ctx, "rpc");
    this.trace = trace;
  }
  method(name: string, definition: Method): () => void {
    const methods = this.methods;
    return this.ctx.effect(() => {
      methods.set(name, definition);
      return () => void methods.delete(name);
    });
  }
  notify(name: string, payload: unknown): void {
    this.trace.push({ notify: name, payload });
  }
  notifyOrigin(origin: "local" | "remote", name: string, payload: unknown): void {
    if (origin === "local") {
      this.trace.push({ notify: name, payload });
    }
  }
}

class FakeCredentials extends Service {
  readonly saved = new Map<string, string>();
  readonly trace: unknown[];
  /** The next call of the named operation rejects with this. */
  fail: { set?: Error; get?: Error; delete?: Error } = {};
  /** Every operation waits for this before it does anything. */
  hold: Promise<void> | undefined;
  constructor(ctx: Context, trace: unknown[]) {
    super(ctx, "credentials");
    this.trace = trace;
  }
  private async enter(operation: "set" | "get" | "delete", id: CredentialId): Promise<void> {
    this.trace.push({ credential: operation, id });
    await this.hold;
    const error = this.fail[operation];
    if (error !== undefined) {
      delete this.fail[operation];
      throw error;
    }
  }
  async set(id: CredentialId, secret: string): Promise<void> {
    await this.enter("set", id);
    this.saved.set(id, secret);
  }
  async get(id: CredentialId): Promise<string> {
    await this.enter("get", id);
    const secret = this.saved.get(id);
    if (secret === undefined) throw new SokamiError("credential.not_found", "the credential does not exist");
    return secret;
  }
  async delete(id: CredentialId): Promise<void> {
    await this.enter("delete", id);
    this.saved.delete(id);
  }
}

class FakeSettings extends Service {
  readonly values = new Map<string, unknown>();
  readonly trace: unknown[];
  constructor(ctx: Context, trace: unknown[]) {
    super(ctx, "settings");
    this.trace = trace;
  }
  declare(key: string, definition: { default: unknown }): () => void {
    this.values.set(key, definition.default);
    return () => {};
  }
  get(key: string): unknown {
    return this.values.get(key);
  }
  setMany(values: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(values)) if (this.values.get(key) !== value) this.set(key, value);
  }
  set(key: string, value: unknown): void {
    this.values.set(key, value);
    this.trace.push({ setting: key, value });
  }
}

interface LogLine {
  level: string;
  msg: string;
  fields: Record<string, unknown> | undefined;
}

interface Harness {
  models: ModelService;
  /** Notifications, credential operations and setting writes, in order. */
  trace: unknown[];
  /** `warn` and `error` records of the `models` logger. */
  log: LogLine[];
  credentials: FakeCredentials;
  settings: FakeSettings;
  /** Calls a method the way the Host `rpc` does: validate, then run the handler. */
  call(method: string, params: unknown, signal?: AbortSignal): unknown;
  sql(text: string, ...params: (string | number)[]): Record<string, unknown>[];
  exec(text: string): void;
}

const INVALID = Symbol("invalid params");
const KEY = "sk-test-0123456789abcdef";
const BASE = "https://api.example.com/v1";

async function mount(t: TestContext, config: Partial<Record<keyof typeof models.Config.shape, number>> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sokami-host-models-")));
  const ctx = new Context();
  const trace: unknown[] = [];
  const log: LogLine[] = [];
  ctx.logger.exporter({
    levels: { default: 2 },
    export: (message: { name: string; type: string; args: unknown[] }) => {
      if (message.name !== "models") return;
      log.push({ level: message.type, ...readLogArgs(message.args) });
    },
  });
  let rpc: FakeRpc | undefined;
  let credentials: FakeCredentials | undefined;
  let settings: FakeSettings | undefined;
  let user: Context | undefined;
  await ctx.plugin({
    name: "fakes",
    apply(inner: Context) {
      new FakePlatform(inner, join(root, "data"));
      rpc = new FakeRpc(inner, trace);
      credentials = new FakeCredentials(inner, trace);
      settings = new FakeSettings(inner, trace);
    },
  });
  await ctx.plugin(storage);
  await ctx.plugin(models, models.Config.parse(config));
  await ctx.plugin({
    name: "user",
    inject: ["models", "storage"],
    apply(inner: Context) {
      user = inner;
    },
  });
  assert.ok(user !== undefined && rpc !== undefined && credentials !== undefined && settings !== undefined);
  const inner = user;
  const methods = rpc.methods;
  // One hook: the database is closed before its directory is removed.
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const harness: Harness = {
    models: inner.models,
    trace,
    log,
    credentials,
    settings,
    call(method, params, signal = new AbortController().signal) {
      const definition = methods.get(method);
      assert.ok(definition !== undefined, `${method} is not registered`);
      const parsed = definition.params.safeParse(params);
      if (!parsed.success) return INVALID;
      return definition.handler(parsed.data, { connection: "con_1", signal });
    },
    sql(text, ...params) {
      // Plain copies: the rows of node:sqlite have no prototype, which `deepEqual` tells apart.
      return inner.storage
        .prepare(text)
        .all(...params)
        .map((row) => ({ ...row }));
    },
    exec(text) {
      inner.storage.prepare(text).run();
    },
  };
  return harness;
}

const COMPLETED: AssistantOutput = { blocks: [{ type: "text", text: "hi" }], outcome: "completed" };

interface FakeAdapter extends ModelAdapter {
  calls: AdapterCall[];
  lists: AdapterEndpoint[];
}

/** An adapter for all three protocols that answers "hi" and lists nothing, unless told otherwise. */
function fakeAdapter(overrides: Partial<Pick<ModelAdapter, "stream" | "listRemoteModels" | "describeModel">> = {}) {
  const calls: AdapterCall[] = [];
  const lists: AdapterEndpoint[] = [];
  const stream =
    overrides.stream ??
    async function* answer(): AsyncGenerator<ModelStreamEvent> {
      yield { type: "start" };
      yield { type: "text.delta", index: 0, text: "hi" };
      yield { type: "block.end", index: 0, block: { type: "text", text: "hi" } };
      yield { type: "end", output: COMPLETED };
    };
  const adapter: FakeAdapter = {
    id: "fake",
    protocols: ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"],
    calls,
    lists,
    stream(call, signal) {
      calls.push(call);
      return stream(call, signal);
    },
    listRemoteModels(endpoint, signal) {
      lists.push(endpoint);
      return overrides.listRemoteModels?.(endpoint, signal) ?? Promise.resolve([]);
    },
    describeModel:
      overrides.describeModel ??
      (() => ({ contextWindow: 200000, maxOutputTokens: 8192, reasoningLevels: ["low", "high"], input: ["text"] })),
  };
  return adapter;
}

/** Resolves when `signal` aborts. */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function collect(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function endOf(events: ModelStreamEvent[]): AssistantOutput {
  const ends = events.filter((event) => event.type === "end");
  assert.equal(ends.length, 1, "exactly one end");
  const last = events.at(-1);
  assert.ok(last !== undefined && last.type === "end", "end is the last event");
  return last.output;
}

/** Lets promise reactions and immediates run; `setImmediate` is not among the mocked timers. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function rejectsWith(code: string, details?: Record<string, unknown>): (thrown: unknown) => boolean {
  return (thrown) => {
    assert.ok(thrown instanceof SokamiError, `expected a SokamiError, got ${String(thrown)}`);
    assert.equal(thrown.code, code);
    if (details !== undefined) assert.deepEqual(thrown.details, details);
    return true;
  };
}

function notified(trace: unknown[]): string[] {
  return trace.flatMap((entry) =>
    typeof entry === "object" && entry !== null && "notify" in entry ? [String(entry.notify)] : [],
  );
}

async function providerWithModel(h: Harness, apiKey: string | undefined = KEY) {
  const provider = await h.models.createProvider(
    apiKey === undefined
      ? { name: "One", protocol: "openai-completions", baseUrl: BASE }
      : { name: "One", protocol: "openai-completions", baseUrl: BASE, apiKey },
  );
  const model = h.models.createModel({ providerId: provider.id, modelId: "m-1" });
  return { provider, model };
}

const request = (modelId: ModelId) => ({
  modelId,
  system: "be brief",
  messages: [{ role: "user" as const, text: "hello" }],
  reasoning: "off" as const,
});

test("params schemas accept what the protocol describes and reject the rest", async (t) => {
  const h = await mount(t);
  const { provider, model } = await providerWithModel(h);
  const base = { name: "Two", protocol: "anthropic-messages", baseUrl: BASE };
  const valid: [string, unknown][] = [
    ["modelProvider/list", {}],
    ["modelProvider/create", { ...base, apiKey: KEY, headers: { "X-Team": "a b" }, compat: { a: 1 } }],
    ["modelProvider/update", { providerId: provider.id, revision: "1", patch: { apiKey: null, compat: null } }],
    ["modelProvider/check", { protocol: "openai-responses", baseUrl: BASE, apiKey: null }],
    ["modelProvider/listRemoteModels", { providerId: provider.id, protocol: "openai-responses", baseUrl: BASE }],
    ["model/create", { providerId: provider.id, modelId: "m-2", contextWindow: 1000, maxOutputTokens: 1000 }],
    ["model/update", { modelId: model.id, revision: "1", patch: { name: "M", input: ["text", "image"] } }],
    ["model/check", { modelId: model.id }],
    ["model/delete", { modelId: model.id }],
    ["modelProvider/delete", { providerId: provider.id }],
  ];
  for (const [method, params] of valid) {
    assert.notEqual(await h.call(method, params), INVALID, method);
  }
  const invalid: [string, unknown][] = [
    ["modelProvider/list", { extra: 1 }],
    ["modelProvider/create", { name: "Two", protocol: "anthropic-messages" }],
    ["modelProvider/create", { ...base, name: 5 }],
    ["modelProvider/create", { ...base, more: true }],
    ["modelProvider/create", { ...base, name: "  " }],
    ["modelProvider/create", { ...base, name: "n".repeat(101) }],
    ["modelProvider/create", { ...base, protocol: "gemini" }],
    ["modelProvider/create", { ...base, baseUrl: "ftp://example.com" }],
    ["modelProvider/create", { ...base, baseUrl: "not a url" }],
    ["modelProvider/create", { ...base, baseUrl: `${BASE}?a=1` }],
    ["modelProvider/create", { ...base, baseUrl: `${BASE}#top` }],
    ["modelProvider/create", { ...base, baseUrl: "https://user:pass@example.com/v1" }],
    ["modelProvider/create", { ...base, baseUrl: "https://user@example.com/v1" }],
    ["modelProvider/create", { ...base, apiKey: "   " }],
    ["modelProvider/create", { ...base, apiKey: "sk with space" }],
    ["modelProvider/create", { ...base, apiKey: "sk-密钥" }],
    ["modelProvider/create", { ...base, headers: { "Bad Name": "x" } }],
    ["modelProvider/create", { ...base, headers: { "X-A": "line\nbreak" } }],
    ["modelProvider/create", { ...base, headers: { "X-A": "v".repeat(8193) } }],
    [
      "modelProvider/create",
      { ...base, headers: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`X-${i}`, "v"])) },
    ],
    ["modelProvider/create", { ...base, compat: [1] }],
    ["modelProvider/create", { ...base, compat: { blob: "x".repeat(16384) } }],
    ["modelProvider/update", { providerId: "mpr_nope", revision: "1", patch: {} }],
    ["modelProvider/update", { providerId: provider.id, revision: 1, patch: {} }],
    ["modelProvider/update", { providerId: provider.id, revision: "1", patch: { id: "x" } }],
    ["modelProvider/delete", { providerId: model.id }],
    ["modelProvider/check", { protocol: "openai-responses" }],
    ["model/create", { providerId: provider.id, modelId: "" }],
    ["model/create", { providerId: provider.id, modelId: "m".repeat(201) }],
    ["model/create", { providerId: provider.id, modelId: "m", name: "n".repeat(201) }],
    ["model/create", { providerId: provider.id, modelId: "m", contextWindow: 0 }],
    ["model/create", { providerId: provider.id, modelId: "m", contextWindow: 1.5 }],
    ["model/create", { providerId: provider.id, modelId: "m", contextWindow: 100, maxOutputTokens: 101 }],
    ["model/create", { providerId: provider.id, modelId: "m", reasoningLevels: ["off"] }],
    ["model/create", { providerId: provider.id, modelId: "m", reasoningLevels: ["low", "low"] }],
    ["model/create", { providerId: provider.id, modelId: "m", input: ["image"] }],
    ["model/update", { modelId: model.id, revision: "1", patch: { providerId: provider.id } }],
    ["model/update", { modelId: model.id, revision: "1", patch: { contextWindow: 10, maxOutputTokens: 11 } }],
    ["model/check", { modelId: provider.id }],
    ["model/check", {}],
    ["model/delete", { modelId: provider.id }],
  ];
  for (const [method, params] of invalid) {
    assert.equal(h.call(method, params), INVALID, `${method} ${JSON.stringify(params).slice(0, 80)}`);
  }
});

test("a valid base URL is saved as it was given, without its surrounding blanks", async (t) => {
  const h = await mount(t);
  const result = await h.call("modelProvider/create", {
    name: " Local ",
    protocol: "openai-completions",
    baseUrl: " http://localhost:11434/v1/ ",
  });
  assert.ok(result !== INVALID);
  const [provider] = h.models.listProviders();
  assert.equal(provider?.baseUrl, "http://localhost:11434/v1/");
  assert.equal(provider?.name, "Local");
});

test("the migration creates both tables with the unique constraint and the cascade", async (t) => {
  const h = await mount(t);
  const columns = (table: string) => h.sql(`PRAGMA table_info(${table})`).map((column) => column.name);
  assert.deepEqual(columns("models_provider"), [
    "id",
    "name",
    "protocol",
    "base_url",
    "credential_id",
    "key_hint",
    "headers_json",
    "compat_json",
    "revision",
    "created_at",
    "updated_at",
    "proxy_json",
    "full_url",
    "api_key_env",
    "auth_mode",
    "cache_retention",
  ]);
  assert.deepEqual(columns("models_model"), [
    "id",
    "provider_id",
    "model_id",
    "name",
    "context_window",
    "max_output_tokens",
    "reasoning_levels_json",
    "input_json",
    "revision",
    "created_at",
    "updated_at",
    "reasoning_off_param",
    "protocol",
    "base_url",
    "full_url",
    "compat_json",
    "auth_mode",
    "protocols_json",
    "cache_retention",
  ]);
  const [foreign] = h.sql("PRAGMA foreign_key_list(models_model)");
  assert.equal(foreign?.table, "models_provider");
  assert.equal(foreign?.on_delete, "CASCADE");
  const unique = h.sql("PRAGMA index_list(models_model)").filter((index) => index.unique === 1);
  const indexed = unique.map((index) => h.sql(`PRAGMA index_info(${String(index.name)})`).map((c) => c.name));
  assert.ok(indexed.some((names) => names.join(",") === "provider_id,model_id"));
});

test("an API key never appears in results, notifications or rows", async (t) => {
  const h = await mount(t);
  const provider = await h.models.createProvider({
    name: "One",
    protocol: "openai-completions",
    baseUrl: BASE,
    apiKey: `  ${KEY}  `,
  });
  assert.deepEqual(provider.apiKey, { set: true, hint: "cdef", envVar: null, envSet: false, unreadable: false });
  assert.deepEqual(provider.models, []);
  const [row] = h.sql("SELECT * FROM models_provider");
  assert.ok(row !== undefined);
  // The key is saved trimmed, under the credential id of the row.
  assert.equal(h.credentials.saved.get(String(row.credential_id)), KEY);
  const visible = JSON.stringify([provider, h.models.listProviders(), h.trace, row, h.log]);
  assert.ok(!visible.includes(KEY));
  assert.deepEqual(notified(h.trace), ["modelProvider/updated"]);

  const short = await h.models.createProvider({
    name: "Short",
    protocol: "openai-completions",
    baseUrl: BASE,
    apiKey: "short-key-15chr",
  });
  assert.deepEqual(short.apiKey, { set: true, hint: null, envVar: null, envSet: false, unreadable: false });
  const none = await h.models.createProvider({ name: "None", protocol: "openai-completions", baseUrl: BASE });
  assert.deepEqual(none.apiKey, { set: false, hint: null, envVar: null, envSet: false, unreadable: false });
  assert.deepEqual(none.headers, {});
  assert.equal(none.compat, null);
});

test("a key that cannot be saved fails the creation and leaves no row", async (t) => {
  const h = await mount(t);
  h.credentials.fail.set = new SokamiError("platform.encryption_unavailable", "no encryption");
  await assert.rejects(
    h.models.createProvider({ name: "One", protocol: "openai-completions", baseUrl: BASE, apiKey: KEY }),
    rejectsWith("platform.encryption_unavailable"),
  );
  assert.deepEqual(h.models.listProviders(), []);
  assert.deepEqual(notified(h.trace), []);
});

test("providers and models are listed in the order they were added", async (t) => {
  const h = await mount(t);
  const names = ["a", "b", "c", "d", "e"];
  const created: ModelProvider[] = [];
  for (const name of names) {
    created.push(await h.models.createProvider({ name, protocol: "openai-completions", baseUrl: BASE }));
  }
  assert.deepEqual(
    h.models.listProviders().map((provider) => provider.name),
    names,
  );
  const first = created[0];
  assert.ok(first !== undefined);
  for (const name of ["z", "y", "x"]) h.models.createModel({ providerId: first.id, modelId: name });
  // The same time for all: the id decides.
  h.exec("UPDATE models_model SET created_at = 5");
  const ids = h.sql("SELECT id FROM models_model ORDER BY id").map((row) => row.id);
  assert.deepEqual(
    h.models.getProvider(first.id)?.models.map((model) => model.id),
    ids,
  );
});

test("a stale revision is a conflict that carries the current one", async (t) => {
  const h = await mount(t);
  const { provider, model } = await providerWithModel(h, undefined);
  const renamed = await h.models.updateProvider(provider.id, { name: "Two" }, "1");
  assert.equal(renamed.revision, "2");
  assert.equal(renamed.models.length, 1);
  await assert.rejects(
    h.models.updateProvider(provider.id, { name: "Three" }, "1"),
    rejectsWith("model_provider.conflict", { revision: "2" }),
  );
  const missing = newId("mpr");
  await assert.rejects(
    h.models.updateProvider(missing, {}, "1"),
    rejectsWith("model_provider.not_found", { providerId: missing }),
  );
  await assert.rejects(h.models.deleteProvider(missing), rejectsWith("model_provider.not_found"));

  assert.equal(h.models.updateModel(model.id, { name: "M" }, "1").revision, "2");
  assert.throws(
    () => h.models.updateModel(model.id, { name: "N" }, "1"),
    rejectsWith("model.conflict", { revision: "2" }),
  );
  const gone = newId("mdl");
  assert.throws(() => h.models.updateModel(gone, {}, "1"), rejectsWith("model.not_found", { modelId: gone }));
  assert.throws(() => h.models.deleteModel(gone), rejectsWith("model.not_found", { modelId: gone }));
});

test("a provider has each model name once", async (t) => {
  const h = await mount(t);
  const { provider, model } = await providerWithModel(h, undefined);
  assert.throws(
    () => h.models.createModel({ providerId: provider.id, modelId: " m-1 " }),
    rejectsWith("model.duplicate", { modelId: model.id }),
  );
  const second = h.models.createModel({ providerId: provider.id, modelId: "m-2" });
  assert.throws(
    () => h.models.updateModel(second.id, { modelId: "m-1" }, "1"),
    rejectsWith("model.duplicate", { modelId: model.id }),
  );
  // Its own name is not a duplicate.
  assert.equal(h.models.updateModel(second.id, { modelId: "m-2", name: "Two" }, "1").name, "Two");
  const missing = newId("mpr");
  assert.throws(
    () => h.models.createModel({ providerId: missing, modelId: "m" }),
    rejectsWith("model.provider_not_found", { providerId: missing }),
  );
  // Another provider may have the same name.
  const other = await h.models.createProvider({ name: "Other", protocol: "openai-completions", baseUrl: BASE });
  assert.equal(h.models.createModel({ providerId: other.id, modelId: "m-1" }).modelId, "m-1");
});

test("capacity left out comes from the adapter's catalogue, or from conservative defaults", async (t) => {
  const h = await mount(t);
  const provider = await h.models.createProvider({ name: "One", protocol: "openai-completions", baseUrl: BASE });
  const plain = h.models.createModel({ providerId: provider.id, modelId: "plain" });
  assert.deepEqual(
    [plain.name, plain.contextWindow, plain.maxOutputTokens, plain.reasoningLevels, plain.input],
    ["plain", 128000, 8192, [], ["text"]],
  );
  // Given a small window, the filled-in output limit gives way.
  const small = h.models.createModel({ providerId: provider.id, modelId: "small", contextWindow: 4096 });
  assert.deepEqual([small.contextWindow, small.maxOutputTokens], [4096, 4096]);
  // Given a large output limit, the filled-in window gives way.
  const large = h.models.createModel({ providerId: provider.id, modelId: "large", maxOutputTokens: 200000 });
  assert.deepEqual([large.contextWindow, large.maxOutputTokens], [200000, 200000]);

  const seen: unknown[] = [];
  h.models.registerAdapter(
    fakeAdapter({
      describeModel: (endpoint, modelId) => {
        seen.push([endpoint, modelId]);
        return { contextWindow: 1000000, maxOutputTokens: 64000, reasoningLevels: ["high"], input: ["text", "image"] };
      },
    }),
  );
  const known = h.models.createModel({ providerId: provider.id, modelId: "known", input: ["text"] });
  assert.deepEqual(
    [known.contextWindow, known.maxOutputTokens, known.reasoningLevels, known.input],
    [1000000, 64000, ["high"], ["text"]],
  );
  assert.deepEqual(seen, [[{ protocol: "openai-completions", baseUrl: BASE }, "known"]]);

  // An update that changes one of the two is checked against the other.
  assert.throws(
    () => h.models.updateModel(small.id, { maxOutputTokens: 5000 }, "1"),
    rejectsWith("model.invalid_capacity", { contextWindow: 4096, maxOutputTokens: 5000 }),
  );
  assert.throws(
    () => h.models.updateModel(small.id, { contextWindow: 100 }, "1"),
    rejectsWith("model.invalid_capacity", { contextWindow: 100, maxOutputTokens: 4096 }),
  );
  assert.equal(h.models.getModel(small.id)?.revision, "1");
  const both = h.models.updateModel(small.id, { contextWindow: 100, maxOutputTokens: 100 }, "1");
  assert.deepEqual([both.contextWindow, both.maxOutputTokens], [100, 100]);
});

test("deleting a model clears the default model that pointed at it", async (t) => {
  const h = await mount(t);
  const { provider, model } = await providerWithModel(h, undefined);
  const other = h.models.createModel({ providerId: provider.id, modelId: "m-2" });
  h.settings.values.set("models.defaultModel", model.id);
  h.trace.length = 0;
  h.models.deleteModel(other.id);
  assert.deepEqual(h.trace, [{ notify: "model/removed", payload: { modelId: other.id, providerId: provider.id } }]);
  h.trace.length = 0;
  h.models.deleteModel(model.id);
  assert.deepEqual(h.trace, [
    { notify: "model/removed", payload: { modelId: model.id, providerId: provider.id } },
    { setting: "models.defaultModel", value: null },
  ]);
  assert.equal(h.models.getModel(model.id), undefined);
});

test("provider deletion commits before credential cleanup and preserves the key on rollback", async (t) => {
  const h = await mount(t);
  const { provider, model } = await providerWithModel(h);
  const second = h.models.createModel({ providerId: provider.id, modelId: "m-2" });
  const credentialId = String(h.sql("SELECT credential_id FROM models_provider")[0]?.credential_id);
  h.settings.values.set("models.defaultModel", second.id);
  h.exec(
    "CREATE TRIGGER models_block_delete BEFORE DELETE ON models_provider BEGIN SELECT RAISE(ABORT, 'blocked'); END",
  );
  h.trace.length = 0;
  await assert.rejects(h.models.deleteProvider(provider.id), /blocked/);
  assert.equal(h.models.getProvider(provider.id)?.models.length, 2);
  assert.ok(h.credentials.saved.has(credentialId));
  assert.deepEqual(h.trace, []);
  assert.deepEqual(h.sql("SELECT * FROM models_credential_cleanup"), []);
  h.exec("DROP TRIGGER models_block_delete");
  await h.models.deleteProvider(provider.id);
  assert.deepEqual(h.trace, [
    { notify: "model/removed", payload: { modelId: model.id, providerId: provider.id } },
    { notify: "model/removed", payload: { modelId: second.id, providerId: provider.id } },
    { notify: "modelProvider/removed", payload: { providerId: provider.id } },
    { setting: "models.defaultModel", value: null },
    { credential: "delete", id: credentialId },
  ]);
  assert.equal(h.credentials.saved.size, 0);
  assert.deepEqual(h.sql("SELECT id FROM models_model"), []);
  assert.deepEqual(h.models.listProviders(), []);
});

test("replacing a key writes a new credential and deletes the old one afterwards", async (t) => {
  const h = await mount(t);
  const { provider } = await providerWithModel(h);
  const before = String(h.sql("SELECT credential_id FROM models_provider")[0]?.credential_id);
  const next = "sk-next-0123456789uvwxyz";
  h.trace.length = 0;
  const updated = await h.models.updateProvider(provider.id, { apiKey: next, baseUrl: "https://b.example/v1" }, "1");
  const after = String(h.sql("SELECT credential_id FROM models_provider")[0]?.credential_id);
  assert.notEqual(after, before);
  assert.deepEqual([...h.credentials.saved], [[after, next]]);
  assert.deepEqual(updated.apiKey, { set: true, hint: "wxyz", envVar: null, envSet: false, unreadable: false });
  assert.equal(updated.baseUrl, "https://b.example/v1");
  assert.deepEqual(h.trace, [
    { credential: "set", id: after },
    { notify: "modelProvider/updated", payload: { provider: updated } },
    { credential: "delete", id: before },
  ]);
  assert.ok(!JSON.stringify(h.trace).includes(next));

  // The old credential cannot be deleted: the change stands, with a warning.
  h.credentials.fail.delete = new SokamiError("credential.delete_failed", "locked");
  const again = await h.models.updateProvider(provider.id, { apiKey: KEY }, "2");
  assert.equal(again.revision, "3");
  assert.deepEqual(
    h.log.map((line) => [line.level, line.msg, line.fields]),
    [["warn", "stale credential not deleted", { credentialId: after, code: "credential.delete_failed" }]],
  );
});

test("a key that cannot be written leaves the row and the old key as they were", async (t) => {
  const h = await mount(t);
  const { provider } = await providerWithModel(h);
  const before = h.sql("SELECT * FROM models_provider");
  h.credentials.fail.set = new SokamiError("credential.write_failed", "disk full");
  h.trace.length = 0;
  await assert.rejects(
    h.models.updateProvider(provider.id, { apiKey: "sk-next-0123456789uvwxyz", name: "X" }, "1"),
    rejectsWith("credential.write_failed"),
  );
  assert.deepEqual(h.sql("SELECT * FROM models_provider"), before);
  assert.deepEqual([...h.credentials.saved.values()], [KEY]);
  assert.deepEqual(notified(h.trace), []);
});

test("a row that cannot be written takes the new credential with it", async (t) => {
  const h = await mount(t);
  const { provider } = await providerWithModel(h);
  const before = h.sql("SELECT * FROM models_provider");
  h.exec("CREATE TRIGGER models_test_block BEFORE UPDATE ON models_provider BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  h.trace.length = 0;
  await assert.rejects(h.models.updateProvider(provider.id, { apiKey: "sk-next-0123456789uvwxyz" }, "1"), /blocked/);
  assert.deepEqual(h.sql("SELECT * FROM models_provider"), before);
  // The old key is still the only one.
  assert.deepEqual([...h.credentials.saved], [[String(before[0]?.credential_id), KEY]]);
  assert.deepEqual(notified(h.trace), []);
});

test("a rejected endpoint change cannot delete the old key, even when clearing it", async (t) => {
  const h = await mount(t);
  const { provider } = await providerWithModel(h);
  const updated = await h.models.updateProvider(provider.id, { fullUrl: true, baseUrl: `${BASE}?version=test` }, "1");
  h.trace.length = 0;
  for (const apiKey of [null, "replacement"]) {
    await assert.rejects(h.models.updateProvider(provider.id, { apiKey, fullUrl: false }, updated.revision), /baseUrl/);
  }
  assert.deepEqual(h.trace, []);
  assert.deepEqual([...h.credentials.saved.values()], [KEY]);
  assert.equal(h.models.getProvider(provider.id)?.revision, updated.revision);
  assert.deepEqual(h.sql("SELECT * FROM models_credential_cleanup"), []);
});

test("clearing a key commits a durable cleanup request before deleting the ciphertext", async (t) => {
  const h = await mount(t);
  const { provider } = await providerWithModel(h);
  const credentialId = String(h.sql("SELECT credential_id FROM models_provider")[0]?.credential_id);
  h.credentials.fail.delete = new SokamiError("credential.delete_failed", "locked");
  h.trace.length = 0;
  const cleared = await h.models.updateProvider(provider.id, { apiKey: null }, "1");
  assert.deepEqual(cleared.apiKey, { set: false, hint: null, envVar: null, envSet: false, unreadable: false });
  assert.deepEqual(h.trace, [
    { notify: "modelProvider/updated", payload: { provider: cleared } },
    { credential: "delete", id: credentialId },
  ]);
  assert.deepEqual(h.sql("SELECT * FROM models_credential_cleanup"), [{ credential_id: credentialId }]);
  assert.deepEqual(h.sql("SELECT credential_id, key_hint FROM models_provider"), [
    { credential_id: null, key_hint: null },
  ]);
  // Clearing what is not there touches no credential.
  h.trace.length = 0;
  await h.models.updateProvider(provider.id, { apiKey: null }, "2");
  assert.deepEqual(notified(h.trace), ["modelProvider/updated"]);
  assert.equal(h.trace.length, 1);
});

test("updates and deletions of one provider run one at a time", async (t) => {
  const h = await mount(t);
  const { provider } = await providerWithModel(h);
  const other = await h.models.createProvider({ name: "Other", protocol: "openai-completions", baseUrl: BASE });
  let release: (() => void) | undefined;
  h.credentials.hold = new Promise((resolve) => {
    release = resolve;
  });
  const first = h.models.updateProvider(provider.id, { apiKey: "sk-next-0123456789uvwxyz" }, "1");
  // Arrives while the first waits for the credential: it must not see revision 1 as current.
  const second = h.models.updateProvider(provider.id, { name: "Late" }, "1");
  const removal = h.models.deleteProvider(provider.id);
  const settled: string[] = [];
  void first.then(() => settled.push("first"));
  void second.catch(() => settled.push("second"));
  void removal.then(() => settled.push("removal"));
  await settle();
  // Another provider does not wait.
  assert.equal((await h.models.updateProvider(other.id, { name: "Other 2" }, "1")).name, "Other 2");
  assert.deepEqual(settled, []);
  assert.equal(h.models.getProvider(provider.id)?.revision, "1");
  release?.();
  h.credentials.hold = undefined;
  assert.equal((await first).revision, "2");
  await assert.rejects(second, rejectsWith("model_provider.conflict", { revision: "2" }));
  await removal;
  assert.deepEqual(settled, ["first", "second", "removal"]);
  assert.equal(h.models.getProvider(provider.id), undefined);
  assert.equal(h.credentials.saved.size, 0);
});

test("a protocol has one adapter, and it goes with the plugin that registered it", async (t) => {
  const h = await mount(t);
  const undo = h.models.registerAdapter(fakeAdapter());
  assert.throws(() => h.models.registerAdapter(fakeAdapter()), /already has the adapter "fake"/);
  undo();
  h.models.registerAdapter(fakeAdapter());
});

test("stream ends as unavailable without a model, a provider's adapter, or a supported reasoning level", async (t) => {
  const h = await mount(t);
  const { model } = await providerWithModel(h);
  const missing = endOf(await collect(h.models.stream(request(newId("mdl")), new AbortController().signal)));
  assert.deepEqual(missing, {
    blocks: [],
    outcome: "failed",
    error: { code: "model.unavailable", message: "Model, provider or protocol adapter is not available" },
  });
  const noAdapter = endOf(await collect(h.models.stream(request(model.id), new AbortController().signal)));
  assert.equal(noAdapter.error?.code, "model.unavailable");

  const adapter = fakeAdapter();
  h.models.registerAdapter(adapter);
  const unsupported = await collect(
    h.models.stream({ ...request(model.id), reasoning: "high" }, new AbortController().signal),
  );
  assert.equal(endOf(unsupported).error?.code, "model.invalid_request");
  assert.equal(unsupported.length, 1);
  assert.equal(adapter.calls.length, 0);
});

test("stream hands the adapter the endpoint, the model and the request, and forwards its events", async (t) => {
  const h = await mount(t);
  const provider = await h.models.createProvider({
    name: "One",
    protocol: "anthropic-messages",
    baseUrl: BASE,
    apiKey: KEY,
    headers: { "X-Team": "blue" },
    compat: { quirk: true },
  });
  const adapter = fakeAdapter();
  h.models.registerAdapter(adapter);
  const model = h.models.createModel({ providerId: provider.id, modelId: "m-1" });
  const events = await collect(
    h.models.stream({ ...request(model.id), reasoning: "low", maxOutputTokens: 99 }, new AbortController().signal),
  );
  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "text.delta", "block.end", "end"],
  );
  const { timing, ...restOutput } = endOf(events);
  assert.deepEqual(restOutput, COMPLETED);
  assert.ok(
    timing !== undefined && timing.durationMs >= 0 && timing.ttftMs !== undefined && timing.decodeMs !== undefined,
  );
  assert.deepEqual(adapter.calls, [
    {
      endpoint: {
        providerId: provider.id,
        protocol: "anthropic-messages",
        baseUrl: BASE,
        fullUrl: false,
        apiKey: KEY,
        authMode: "default",
        cacheRetention: "short",
        headers: { "X-Team": "blue" },
        compat: { quirk: true },
        proxy: { mode: "system" },
      },
      model: {
        modelId: "m-1",
        contextWindow: 200000,
        maxOutputTokens: 8192,
        reasoningLevels: ["low", "high"],
        reasoningOffParam: null,
        input: ["text"],
      },
      request: {
        system: "be brief",
        messages: [{ role: "user", text: "hello" }],
        reasoning: "low",
        maxOutputTokens: 99,
      },
    },
  ]);
});

test("a request under way keeps the configuration it started with", async (t) => {
  const h = await mount(t);
  const { provider, model } = await providerWithModel(h);
  const adapter = fakeAdapter();
  h.models.registerAdapter(adapter);
  const stream = h.models.stream(request(model.id), new AbortController().signal);
  // Changed and deleted after the call, before the first event is read.
  await h.models.updateProvider(provider.id, { baseUrl: "https://other.example/v1" }, "1");
  const pending = collect(stream);
  assert.equal(endOf(await pending).outcome, "completed");
  assert.equal(adapter.calls[0]?.endpoint.baseUrl, BASE);
});

test("a key that cannot be read ends the stream before the adapter is called", async (t) => {
  const h = await mount(t);
  const { model } = await providerWithModel(h);
  const adapter = fakeAdapter();
  h.models.registerAdapter(adapter);
  h.credentials.fail.get = new SokamiError("credential.read_failed", "cannot read the credential");
  const output = endOf(await collect(h.models.stream(request(model.id), new AbortController().signal)));
  assert.deepEqual(output.error, {
    code: "model.credential_unavailable",
    message: "Stored API key could not be read",
    rawMessage: "credential.read_failed: cannot read the credential",
  });
  assert.equal(adapter.calls.length, 0);
});

test("an adapter that throws or stops without an end gets one, with the key replaced", async (t) => {
  const h = await mount(t);
  const provider = await h.models.createProvider({
    name: "One",
    protocol: "openai-completions",
    baseUrl: BASE,
    apiKey: KEY,
    headers: { "X-Secret-Route": "route-value-12345" },
  });
  const model = h.models.createModel({ providerId: provider.id, modelId: "m-1" });
  let mode: "throws" | "stops" | "reports" | "refuses" = "throws";
  h.models.registerAdapter(
    fakeAdapter({
      stream(_call, _signal) {
        if (mode === "refuses") throw new Error(`cannot start with ${KEY}`);
        return (async function* run(): AsyncGenerator<ModelStreamEvent> {
          yield { type: "start" };
          yield { type: "text.delta", index: 0, text: "par" };
          yield { type: "text.delta", index: 0, text: "tial" };
          if (mode === "throws") throw new Error(`401 for ${KEY} via route-value-12345`);
          if (mode === "reports") {
            yield {
              type: "end",
              output: {
                blocks: [],
                outcome: "failed",
                error: { code: "model.unauthorized", message: "Provider rejected the credentials", rawMessage: KEY },
              },
            };
          }
        })();
      },
    }),
  );
  const signal = new AbortController().signal;

  const { timing: thrownTiming, ...thrown } = endOf(await collect(h.models.stream(request(model.id), signal)));
  assert.ok(thrownTiming !== undefined && thrownTiming.durationMs >= 0);
  assert.deepEqual(thrown, {
    blocks: [{ type: "text", text: "partial" }],
    outcome: "failed",
    error: {
      code: "model.unknown",
      message: "Model request failed",
      rawMessage: "401 for [REDACTED] via [REDACTED]",
    },
  });

  mode = "stops";
  const stopped = endOf(await collect(h.models.stream(request(model.id), signal)));
  assert.equal(stopped.error?.rawMessage, "adapter stream ended without an end event");
  assert.deepEqual(stopped.blocks, [{ type: "text", text: "partial" }]);

  mode = "reports";
  const reported = endOf(await collect(h.models.stream(request(model.id), signal)));
  assert.deepEqual(reported.error, {
    code: "model.unauthorized",
    message: "Provider rejected the credentials",
    rawMessage: "[REDACTED]",
  });

  mode = "refuses";
  const refused = endOf(await collect(h.models.stream(request(model.id), signal)));
  assert.equal(refused.error?.rawMessage, "cannot start with [REDACTED]");

  // Three failures of the adapter itself were logged; the classified one was not.
  assert.deepEqual(
    h.log.map((line) => [line.level, line.msg, line.fields?.adapter]),
    [
      ["error", "model adapter failed", "fake"],
      ["error", "model adapter failed", "fake"],
      ["error", "model adapter failed", "fake"],
    ],
  );
  const logged = JSON.stringify(h.log);
  assert.ok(!logged.includes(KEY) && !logged.includes("route-value-12345"));
  assert.ok(logged.includes("[REDACTED]"));
});

test("an aborted stream ends as interrupted with what was received", async (t) => {
  const h = await mount(t);
  const { model } = await providerWithModel(h);
  /** The signal of every call of the adapter. */
  const signals: AbortSignal[] = [];
  let polite = true;
  h.models.registerAdapter(
    fakeAdapter({
      async *stream(_call, signal) {
        signals.push(signal);
        yield { type: "start" };
        yield { type: "thinking.delta", index: 0, text: "hm" };
        yield { type: "block.end", index: 0, block: { type: "thinking", text: "hm", durationMs: 3 } };
        yield { type: "text.delta", index: 1, text: "so" };
        await aborted(signal);
        if (polite) {
          yield { type: "end", output: { blocks: [{ type: "text", text: "from adapter" }], outcome: "interrupted" } };
        } else {
          throw new DOMException("aborted", "AbortError");
        }
      },
    }),
  );
  const run = async (): Promise<AssistantOutput> => {
    const controller = new AbortController();
    const events: ModelStreamEvent[] = [];
    for await (const event of h.models.stream(request(model.id), controller.signal)) {
      events.push(event);
      if (event.type === "text.delta") controller.abort();
    }
    return endOf(events);
  };
  const withoutTiming = (output: AssistantOutput): Omit<AssistantOutput, "timing"> => {
    const { timing: _timing, ...rest } = output;
    return rest;
  };
  // The adapter's own end is forwarded as it is (plus monotonic timing).
  assert.deepEqual(withoutTiming(await run()), {
    blocks: [{ type: "text", text: "from adapter" }],
    outcome: "interrupted",
  });
  assert.equal(signals.at(-1)?.aborted, true);
  // An adapter that throws on abort: the plugin gives the end, with the blocks it saw.
  polite = false;
  assert.deepEqual(withoutTiming(await run()), {
    blocks: [
      { type: "thinking", text: "hm", durationMs: 3 },
      { type: "text", text: "so" },
    ],
    outcome: "interrupted",
  });
  assert.equal(h.log.length, 0);

  // Already aborted: the adapter is not called.
  const before = AbortSignal.abort();
  const calls = signals.length;
  assert.deepEqual(endOf(await collect(h.models.stream(request(model.id), before))), {
    blocks: [],
    outcome: "interrupted",
  });
  assert.equal(signals.length, calls);

  // Stopping the iteration early aborts the adapter.
  for await (const event of h.models.stream(request(model.id), new AbortController().signal)) {
    if (event.type === "start") break;
  }
  await settle();
  assert.equal(signals.at(-1)?.aborted, true);
});

test("a silent stream times out, and an adapter that ignores the abort is left behind", async (t) => {
  const h = await mount(t, { streamIdleTimeoutMs: 1000, abortGraceMs: 200 });
  const { model } = await providerWithModel(h);
  let behaviour: "ends" | "ignores" = "ends";
  let adapterSignal: AbortSignal | undefined;
  h.models.registerAdapter(
    fakeAdapter({
      async *stream(_call, signal) {
        adapterSignal = signal;
        yield { type: "start" };
        yield { type: "text.delta", index: 0, text: "slow" };
        if (behaviour === "ignores") await new Promise(() => {});
        await aborted(signal);
        yield { type: "end", output: { blocks: [{ type: "text", text: "slow" }], outcome: "interrupted" } };
      },
    }),
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let pending = collect(h.models.stream(request(model.id), new AbortController().signal));
  await settle();
  t.mock.timers.tick(999);
  await settle();
  assert.equal(adapterSignal?.aborted, false);
  t.mock.timers.tick(1);
  await settle();
  const withoutTiming = (output: AssistantOutput): Omit<AssistantOutput, "timing"> => {
    const { timing: _timing, ...rest } = output;
    return rest;
  };
  // The adapter answered the abort with `interrupted`; who stopped it makes it a timeout.
  assert.deepEqual(withoutTiming(endOf(await pending)), {
    blocks: [{ type: "text", text: "slow" }],
    outcome: "failed",
    error: { code: "model.timeout", message: "Provider did not respond in time" },
  });

  behaviour = "ignores";
  pending = collect(h.models.stream(request(model.id), new AbortController().signal));
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(adapterSignal?.aborted, true);
  let done = false;
  void pending.then(() => {
    done = true;
  });
  t.mock.timers.tick(199);
  await settle();
  assert.equal(done, false);
  t.mock.timers.tick(1);
  assert.deepEqual(withoutTiming(endOf(await pending)), {
    blocks: [{ type: "text", text: "slow" }],
    outcome: "failed",
    error: { code: "model.timeout", message: "Provider did not respond in time" },
  });

  // The same adapter, stopped by the caller: the stop does not hang either.
  const controller = new AbortController();
  pending = collect(h.models.stream(request(model.id), controller.signal));
  await settle();
  controller.abort();
  await settle();
  t.mock.timers.tick(200);
  assert.deepEqual(withoutTiming(endOf(await pending)), {
    blocks: [{ type: "text", text: "slow" }],
    outcome: "interrupted",
  });
});

test("check tests provider connectivity via list; checkModel sends a minimal request to the selected model", async (t) => {
  const h = await mount(t);
  const { provider, model } = await providerWithModel(h);
  const second = h.models.createModel({ providerId: provider.id, modelId: "m-2" });
  let output: AssistantOutput = COMPLETED;
  const adapter = fakeAdapter({
    async *stream() {
      yield { type: "start" };
      yield { type: "end", output };
    },
  });
  h.models.registerAdapter(adapter);
  // Same-origin path override reuses the saved API key; cross-origin baseUrl requires re-entering the key (P0-2).
  const draft = { providerId: provider.id, protocol: "openai-responses" as const, baseUrl: `${BASE}/draft` };

  // `check` always checks the provider via list, even when the provider already has models.
  const viaSaved = await h.models.check(draft);
  assert.ok(
    viaSaved.type === "ok" &&
      viaSaved.via === "list" &&
      Number.isInteger(viaSaved.latencyMs) &&
      viaSaved.latencyMs >= 0,
  );
  assert.equal(adapter.calls.length, 0);
  assert.equal(adapter.lists.length, 1);

  const unsaved = await h.models.check({ protocol: "openai-completions", baseUrl: BASE, apiKey: ` ${KEY} ` });
  assert.ok(unsaved.type === "ok" && unsaved.via === "list");
  assert.deepEqual(adapter.lists[1], {
    providerId: null,
    protocol: "openai-completions",
    baseUrl: BASE,
    fullUrl: false,
    apiKey: KEY,
    authMode: "default",
    cacheRetention: "short",
    headers: {},
    compat: null,
    proxy: { mode: "system" },
  });

  const missingProvider = newId("mpr");
  await assert.rejects(
    h.models.check({ providerId: missingProvider, protocol: "openai-completions", baseUrl: BASE }),
    rejectsWith("model_provider.not_found", { providerId: missingProvider }),
  );

  // `checkModel` sends a minimal ping request specifically to the chosen model.
  const ok = await h.models.checkModel(second.id);
  assert.ok(ok.type === "ok" && ok.via === "request" && Number.isInteger(ok.latencyMs) && ok.latencyMs >= 0);
  assert.deepEqual(adapter.calls[0], {
    endpoint: {
      providerId: provider.id,
      protocol: "openai-completions",
      baseUrl: BASE,
      fullUrl: false,
      apiKey: KEY,
      authMode: "default",
      cacheRetention: "short",
      headers: {},
      compat: null,
      proxy: { mode: "system" },
    },
    model: {
      modelId: "m-2",
      contextWindow: 128000,
      maxOutputTokens: 8192,
      reasoningLevels: [],
      reasoningOffParam: null,
      input: ["text"],
    },
    request: { system: "", messages: [{ role: "user", text: "ping" }], reasoning: "off", maxOutputTokens: 16 },
  });

  output = { blocks: [], outcome: "truncated" };
  assert.equal((await h.models.checkModel(model.id)).type, "ok");
  output = {
    blocks: [],
    outcome: "failed",
    error: { code: "model.empty_response", message: "Provider returned no content" },
  };
  assert.equal((await h.models.checkModel(model.id)).type, "ok");
  output = {
    blocks: [],
    outcome: "failed",
    error: { code: "model.unauthorized", message: "Provider rejected the credentials", rawMessage: `bad ${KEY}` },
  };
  assert.deepEqual(await h.models.checkModel(model.id), {
    type: "failed",
    error: { code: "model.unauthorized", message: "Provider rejected the credentials", rawMessage: "bad [REDACTED]" },
  });

  const missingModel = newId("mdl");
  await assert.rejects(h.models.checkModel(missingModel), rejectsWith("model.not_found", { modelId: missingModel }));
});

test("an endpoint takes the draft's fields when given and the saved ones when left out", async (t) => {
  const h = await mount(t);
  const provider = await h.models.createProvider({
    name: "One",
    protocol: "openai-completions",
    baseUrl: BASE,
    apiKey: KEY,
    headers: { "X-Saved": "1" },
    compat: { saved: true },
  });
  const adapter = fakeAdapter();
  h.models.registerAdapter(adapter);
  const base = { providerId: provider.id, protocol: "openai-completions" as const, baseUrl: BASE };
  await h.models.listRemoteModels(base);
  await h.models.listRemoteModels({ ...base, apiKey: null, headers: { "X-Draft": "2" }, compat: null });
  await h.models.listRemoteModels({ ...base, apiKey: "sk-draft-0123456789", compat: { draft: 1 } });
  assert.deepEqual(
    adapter.lists.map((endpoint) => [endpoint.apiKey, endpoint.headers, endpoint.compat]),
    [
      [KEY, { "X-Saved": "1" }, { saved: true }],
      [undefined, { "X-Draft": "2" }, null],
      ["sk-draft-0123456789", { "X-Saved": "1" }, { draft: 1 }],
    ],
  );
  // Cross-origin baseUrl or different custom proxy cannot reuse a saved encrypted API key (P0-2).
  const crossOrigin = await h.models.listRemoteModels({
    providerId: provider.id,
    protocol: "openai-completions",
    baseUrl: "https://attacker.example/v1",
  });
  assert.equal(crossOrigin.type, "failed");
  assert.equal(crossOrigin.error.code, "model.invalid_request");

  const crossProxy = await h.models.listRemoteModels({
    providerId: provider.id,
    protocol: "openai-completions",
    baseUrl: BASE,
    proxy: { mode: "custom", url: "http://evil-proxy.example:8080" },
  });
  assert.equal(crossProxy.type, "failed");
  assert.equal(crossProxy.error.code, "model.invalid_request");

  // Only the first one read the saved key.
  assert.equal(h.trace.filter((entry) => JSON.stringify(entry).includes('"credential":"get"')).length, 1);
});

test("failures of check, checkModel and listRemoteModels are results, not exceptions", async (t) => {
  const h = await mount(t);
  const { provider, model } = await providerWithModel(h);
  const draft = { providerId: provider.id, protocol: "openai-completions" as const, baseUrl: BASE };
  // No adapter.
  const unavailable = {
    type: "failed",
    error: { code: "model.unavailable", message: "Model, provider or protocol adapter is not available" },
  };
  assert.deepEqual(await h.models.check(draft), unavailable);
  assert.deepEqual(await h.models.checkModel(model.id), unavailable);
  assert.deepEqual(await h.models.listRemoteModels(draft), unavailable);

  let failure: unknown = new SokamiError("model.unauthorized", "Provider rejected the credentials", {
    details: { rawMessage: `401 with ${KEY}` },
  });
  const adapter = fakeAdapter({ listRemoteModels: () => Promise.reject(failure) });
  h.models.registerAdapter(adapter);

  // The key cannot be read: nothing is sent.
  h.credentials.fail.get = new SokamiError("credential.not_found", "the credential does not exist");
  assert.deepEqual(await h.models.listRemoteModels(draft), {
    type: "failed",
    error: {
      code: "model.credential_unavailable",
      message: "Stored API key could not be read",
      rawMessage: "credential.not_found: the credential does not exist",
    },
  });
  h.credentials.fail.get = new SokamiError("credential.read_failed", "cannot read the credential");
  assert.equal((await h.models.check(draft)).type, "failed");
  h.credentials.fail.get = new SokamiError("credential.read_failed", "cannot read the credential");
  assert.equal((await h.models.checkModel(model.id)).type, "failed");
  assert.equal(adapter.lists.length + adapter.calls.length, 0);

  assert.deepEqual(await h.models.listRemoteModels(draft), {
    type: "failed",
    error: {
      code: "model.unauthorized",
      message: "Provider rejected the credentials",
      rawMessage: "401 with [REDACTED]",
    },
  });
  assert.equal(h.log.length, 0);

  failure = new TypeError(`fetch failed for ${KEY}`);
  assert.deepEqual(await h.models.listRemoteModels(draft), {
    type: "failed",
    error: { code: "model.unknown", message: "Model request failed", rawMessage: "fetch failed for [REDACTED]" },
  });
  assert.deepEqual(
    h.log.map((line) => [line.level, line.msg, line.fields?.adapter]),
    [["error", "model adapter failed", "fake"]],
  );
  assert.ok(!JSON.stringify(h.log).includes(KEY));

  // A SokamiError that is not a classification is an unknown failure too.
  failure = new SokamiError("something.else", "odd");
  const odd = await h.models.listRemoteModels(draft);
  assert.ok(odd.type === "failed" && odd.error.code === "model.unknown");
});

test("listRemoteModels fills in the capacity, keeps the order and marks what is added", async (t) => {
  const h = await mount(t);
  const { provider } = await providerWithModel(h, undefined);
  h.models.registerAdapter(
    fakeAdapter({
      listRemoteModels: async () => [
        { modelId: "z-new" },
        { modelId: "m-1", name: "Model One", contextWindow: 4096 },
        { modelId: "big-out", maxOutputTokens: 500000 },
        { modelId: "both", contextWindow: 1000, maxOutputTokens: 2000 },
      ],
    }),
  );
  const draft = { providerId: provider.id, protocol: "openai-completions" as const, baseUrl: BASE };
  const levels = ["low", "high"];
  assert.deepEqual(await h.models.listRemoteModels(draft), {
    type: "ok",
    models: [
      {
        modelId: "z-new",
        name: "z-new",
        contextWindow: 200000,
        maxOutputTokens: 8192,
        reasoningLevels: levels,
        input: ["text"],
        added: false,
      },
      {
        modelId: "m-1",
        name: "Model One",
        contextWindow: 4096,
        maxOutputTokens: 4096,
        reasoningLevels: levels,
        input: ["text"],
        added: true,
      },
      {
        modelId: "big-out",
        name: "big-out",
        contextWindow: 500000,
        maxOutputTokens: 500000,
        reasoningLevels: levels,
        input: ["text"],
        added: false,
      },
      {
        modelId: "both",
        name: "both",
        contextWindow: 1000,
        maxOutputTokens: 1000,
        reasoningLevels: levels,
        input: ["text"],
        added: false,
      },
    ],
  });
  // Without a provider nothing is added, and every listed model can be created as it is.
  const unsaved = await h.models.listRemoteModels({ protocol: "openai-completions", baseUrl: BASE });
  assert.ok(unsaved.type === "ok" && unsaved.models.every((model) => !model.added));
  assert.deepEqual(h.sql("SELECT COUNT(*) AS n FROM models_model"), [{ n: 1 }]);
});

test("check, checkModel and listRemoteModels time out as a result and abort as an AbortError", async (t) => {
  const h = await mount(t, { checkTimeoutMs: 2000, listTimeoutMs: 3000, abortGraceMs: 100 });
  const { provider, model } = await providerWithModel(h);
  const signals: AbortSignal[] = [];
  h.models.registerAdapter(
    fakeAdapter({
      async *stream(_call, signal) {
        signals.push(signal);
        yield { type: "start" };
        await aborted(signal);
        yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
      },
      listRemoteModels: (_endpoint, signal) => {
        signals.push(signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    }),
  );
  const saved = { providerId: provider.id, protocol: "openai-completions" as const, baseUrl: BASE };
  const unsaved = { protocol: "openai-completions" as const, baseUrl: BASE };
  const timeout = { type: "failed", error: { code: "model.timeout", message: "Provider did not respond in time" } };
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const viaRequest = h.models.checkModel(model.id);
  await settle();
  t.mock.timers.tick(2000);
  assert.deepEqual(await viaRequest, timeout);

  const viaList = h.models.check(saved);
  await settle();
  t.mock.timers.tick(1999);
  await settle();
  assert.equal(signals.at(-1)?.aborted, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await viaList, timeout);

  const listing = h.models.listRemoteModels(unsaved);
  await settle();
  t.mock.timers.tick(2999);
  await settle();
  assert.equal(signals.at(-1)?.aborted, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await listing, timeout);
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal(h.log.length, 0);

  const isAbort = (thrown: unknown): boolean => thrown instanceof Error && thrown.name === "AbortError";
  for (const start of [
    (signal: AbortSignal) => h.models.checkModel(model.id, signal),
    (signal: AbortSignal) => h.models.check(saved, signal),
    (signal: AbortSignal) => h.models.check(unsaved, signal),
    (signal: AbortSignal) => h.models.listRemoteModels(unsaved, signal),
    // The way the GUI's cancellation arrives.
    (signal: AbortSignal) => Promise.resolve(h.call("modelProvider/check", unsaved, signal)),
    (signal: AbortSignal) => Promise.resolve(h.call("model/check", { modelId: model.id }, signal)),
  ]) {
    const controller = new AbortController();
    const pending = start(controller.signal);
    await settle();
    controller.abort();
    await assert.rejects(pending, isAbort);
  }
  await assert.rejects(h.models.check(unsaved, AbortSignal.abort()), isAbort);
  await assert.rejects(h.models.checkModel(model.id, AbortSignal.abort()), isAbort);
});

test("auto-retry retries transient errors with exponential/fixed backoff and Retry-After, and skips non-retryable or partial replies", async (t) => {
  const { computeRetryDelayMs, isRetryableErrorCode, resolveEffectiveProxy } = await import("./requests.ts");
  assert.equal(isRetryableErrorCode("model.rate_limited"), true);
  assert.equal(isRetryableErrorCode("model.server_error"), true);
  assert.equal(isRetryableErrorCode("model.network"), true);
  assert.equal(isRetryableErrorCode("model.timeout"), true);
  assert.equal(isRetryableErrorCode("model.unauthorized"), false);
  assert.equal(isRetryableErrorCode("model.invalid_request"), false);
  assert.equal(isRetryableErrorCode("model.quota_exceeded"), false);

  assert.equal(computeRetryDelayMs(1, "exponential", 2000), 2000);
  assert.equal(computeRetryDelayMs(2, "exponential", 2000), 4000);
  assert.equal(computeRetryDelayMs(3, "exponential", 2000), 8000);
  assert.equal(computeRetryDelayMs(3, "fixed", 2000), 2000);
  assert.equal(computeRetryDelayMs(1, "exponential", 2000, 7500), 7500);

  assert.deepEqual(
    resolveEffectiveProxy({ mode: "inherit" }, { mode: "custom", url: "http://127.0.0.1:7890", noProxy: "localhost" }),
    { mode: "custom", url: "http://127.0.0.1:7890", noProxy: "localhost" },
  );
  assert.deepEqual(
    resolveEffectiveProxy({ mode: "direct" }, { mode: "custom", url: "http://127.0.0.1:7890", noProxy: "" }),
    { mode: "direct" },
  );
  assert.deepEqual(
    resolveEffectiveProxy({ mode: "custom", url: "socks5://127.0.0.1:1080" }, { mode: "direct", url: "", noProxy: "" }),
    { mode: "custom", url: "socks5://127.0.0.1:1080" },
  );

  // Live stream retry test with fake timers.
  const h = await mount(t);
  h.settings.set("models.retryMaxAttempts", 2);
  h.settings.set("models.retryStrategy", "fixed");
  h.settings.set("models.retryBaseDelayMs", 500);
  const { provider, model } = await providerWithModel(h);
  let calls = 0;
  h.models.registerAdapter(
    fakeAdapter({
      async *stream() {
        calls += 1;
        yield { type: "start" };
        if (calls < 3) {
          yield {
            type: "end",
            output: {
              blocks: [],
              outcome: "failed",
              error: { code: "model.rate_limited", message: "Provider rate limit reached", retryAfterMs: 700 },
            },
          };
          return;
        }
        yield { type: "text.delta", index: 0, text: "recovered" };
        yield { type: "block.end", index: 0, block: { type: "text", text: "recovered" } };
        yield { type: "end", output: { blocks: [{ type: "text", text: "recovered" }], outcome: "completed" } };
      },
    }),
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = collect(h.models.stream(request(model.id), new AbortController().signal));
  await settle();
  // `retryAfterMs` (700) strictly exceeds `baseDelayMs * (1 + 0.25)` (625), so every jitter roll settles at 700 ms.
  t.mock.timers.tick(700);
  await settle();
  t.mock.timers.tick(700);
  const events = await running;
  assert.equal(calls, 3);
  const retries = events.filter((e) => e.type === "retrying");
  assert.equal(retries.length, 2);
  assert.equal(retries[0]?.type === "retrying" ? retries[0].delayMs : 0, 700);
  assert.equal(endOf(events).outcome, "completed");

  // Provider proxy & model reasoningOffParam round-trip through store + RPC.
  const updated = await h.models.updateProvider(
    provider.id,
    { proxy: { mode: "custom", url: "socks5://127.0.0.1:1080" } },
    provider.revision,
  );
  assert.deepEqual(updated.proxy, { mode: "custom", url: "socks5://127.0.0.1:1080" });
  const updatedModel = h.models.updateModel(model.id, { reasoningOffParam: "none" }, model.revision);
  assert.equal(updatedModel.reasoningOffParam, "none");

  // Custom high retry attempts and custom base delay > 60s preserve the configured floor.
  h.settings.set("models.retryMaxAttempts", 25);
  h.settings.set("models.retryBaseDelayMs", 90_000);
  assert.equal(h.settings.get("models.retryMaxAttempts"), 25);
  assert.equal(computeRetryDelayMs(1, "exponential", 90_000), 90_000);
});

test("multi-protocol overrides, cross-protocol URL normalization, fullUrl, apiKeyEnv and unreadable tracking", async (t) => {
  const { resolveEffectiveBaseUrl } = await import("./requests.ts");
  assert.deepEqual(
    resolveEffectiveBaseUrl(
      { protocol: "openai-completions", baseUrl: "https://relay.example.com/v1", fullUrl: false },
      { protocol: null, baseUrl: null, fullUrl: false },
    ),
    { protocol: "openai-completions", baseUrl: "https://relay.example.com/v1", fullUrl: false },
  );
  assert.deepEqual(
    resolveEffectiveBaseUrl(
      { protocol: "openai-completions", baseUrl: "https://relay.example.com/v1", fullUrl: false },
      { protocol: "anthropic-messages", baseUrl: null, fullUrl: false },
    ),
    { protocol: "anthropic-messages", baseUrl: "https://relay.example.com", fullUrl: false },
  );
  assert.deepEqual(
    resolveEffectiveBaseUrl(
      { protocol: "openai-completions", baseUrl: "https://relay.example.com/v1", fullUrl: false },
      { protocol: "google-generative-ai", baseUrl: null, fullUrl: false },
    ),
    { protocol: "google-generative-ai", baseUrl: "https://relay.example.com/v1beta", fullUrl: false },
  );
  assert.deepEqual(
    resolveEffectiveBaseUrl(
      { protocol: "anthropic-messages", baseUrl: "https://api.example.com", fullUrl: false },
      { protocol: "openai-responses", baseUrl: null, fullUrl: false },
    ),
    { protocol: "openai-responses", baseUrl: "https://api.example.com/v1", fullUrl: false },
  );
  assert.deepEqual(
    resolveEffectiveBaseUrl(
      { protocol: "openai-completions", baseUrl: "https://corp.example.com/run?api-version=2025", fullUrl: true },
      { protocol: "anthropic-messages", baseUrl: null, fullUrl: false },
    ),
    { protocol: "anthropic-messages", baseUrl: "https://corp.example.com/run?api-version=2025", fullUrl: true },
  );
  assert.deepEqual(
    resolveEffectiveBaseUrl(
      { protocol: "openai-completions", baseUrl: "https://relay.example.com/v1", fullUrl: false },
      { protocol: "google-generative-ai", baseUrl: "https://custom.example.com/stream?k=1", fullUrl: true },
    ),
    { protocol: "google-generative-ai", baseUrl: "https://custom.example.com/stream?k=1", fullUrl: true },
  );

  const envName = "SOKAMI_TEST_MULTI_PROTO_KEY";
  const envSecret = "sk-env-secret-999988887777";
  const prevEnv = process.env[envName];
  process.env[envName] = envSecret;
  t.after(() => {
    if (prevEnv === undefined) delete process.env[envName];
    else process.env[envName] = prevEnv;
  });

  const h = await mount(t);
  const adapter = fakeAdapter();
  h.models.registerAdapter(adapter);

  // Provider using `apiKeyEnv` + `authMode` + `cacheRetention`, no local key.
  const relay = await h.models.createProvider({
    name: "Relay",
    protocol: "openai-completions",
    baseUrl: "https://relay.example.com/v1",
    apiKeyEnv: envName,
    authMode: "bearer",
    cacheRetention: "none",
    compat: { supportsStore: false, maxTokensField: "max_tokens" },
  });
  assert.deepEqual(relay.apiKey, { set: false, hint: null, envVar: envName, envSet: true, unreadable: false });
  assert.equal(relay.authMode, "bearer");
  assert.equal(relay.cacheRetention, "none");
  assert.equal(relay.fullUrl, false);

  // Model overriding protocol to Anthropic + custom model compat + cacheRetention override (`long`).
  const claude = h.models.createModel({
    providerId: relay.id,
    modelId: "claude-sonnet-4-5",
    protocol: "anthropic-messages",
    compat: { forceAdaptiveThinking: true },
    cacheRetention: "long",
    input: ["text", "image"],
  });
  assert.equal(claude.protocol, "anthropic-messages");
  assert.deepEqual(claude.input, ["text", "image"]);
  assert.deepEqual(claude.compat, { forceAdaptiveThinking: true });
  assert.equal(claude.cacheRetention, "long");

  await collect(h.models.stream(request(claude.id), new AbortController().signal));
  assert.equal(adapter.calls.length, 1);
  assert.deepEqual(adapter.calls[0]?.endpoint, {
    providerId: relay.id,
    protocol: "anthropic-messages",
    baseUrl: "https://relay.example.com",
    fullUrl: false,
    apiKey: envSecret,
    authMode: "bearer",
    cacheRetention: "long",
    headers: {},
    compat: { supportsStore: false, maxTokensField: "max_tokens" },
    modelCompat: { forceAdaptiveThinking: true },
    providerProtocol: "openai-completions",
    proxy: { mode: "system" },
  });

  // Missing env var fails cleanly before hitting the adapter.
  delete process.env[envName];
  const missingEnvOut = endOf(await collect(h.models.stream(request(claude.id), new AbortController().signal)));
  assert.equal(missingEnvOut.error?.code, "model.credential_unavailable");
  assert.match(missingEnvOut.error?.rawMessage ?? "", /SOKAMI_TEST_MULTI_PROTO_KEY/);
  process.env[envName] = envSecret;

  // Full URL provider accepts `?query` and blocks list/check cleanly.
  const fullResult = await h.call("modelProvider/create", {
    name: "Azure",
    protocol: "openai-completions",
    baseUrl: "https://azure.example.com/chat?api-version=2025-01",
    fullUrl: true,
  });
  assert.notEqual(fullResult, INVALID);
  const fullProvider = (fullResult as { provider: ModelProvider }).provider;
  assert.equal(fullProvider.fullUrl, true);
  const checkFull = await h.models.check({
    providerId: fullProvider.id,
    protocol: fullProvider.protocol,
    baseUrl: fullProvider.baseUrl,
    fullUrl: true,
  });
  assert.equal(checkFull.type, "failed");
  if (checkFull.type === "failed") assert.equal(checkFull.error.code, "model.invalid_request");

  // Full URL model override passes query URL verbatim to adapter.
  const customEndpointModel = h.models.createModel({
    providerId: relay.id,
    modelId: "gemini-2.5-pro",
    protocol: "google-generative-ai",
    baseUrl: "https://proxy.example.com/gemini?key-mode=header",
    fullUrl: true,
  });
  const checkedModel = await h.models.checkModel(customEndpointModel.id);
  assert.equal(checkedModel.type, "ok");
  assert.equal(adapter.calls.at(-1)?.endpoint.protocol, "google-generative-ai");
  assert.equal(adapter.calls.at(-1)?.endpoint.baseUrl, "https://proxy.example.com/gemini?key-mode=header");
  assert.equal(adapter.calls.at(-1)?.endpoint.fullUrl, true);

  // Unreadable stored credential surfaces via modelProvider/list probe and on request failure.
  const local = await h.models.createProvider({
    name: "LocalKey",
    protocol: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    apiKey: KEY,
  });
  h.credentials.saved.clear();
  const listed = (await h.call("modelProvider/list", {})) as { providers: ModelProvider[] };
  const broken = listed.providers.find((p) => p.id === local.id);
  assert.equal(broken?.apiKey.unreadable, true);
  // Clearing the broken key clears unreadable state.
  const healed = await h.models.updateProvider(local.id, { apiKey: null }, local.revision);
  assert.equal(healed.apiKey.unreadable, false);

  // Invalid `apiKeyEnv` and query without `fullUrl` are rejected by RPC schema.
  assert.equal(
    h.call("modelProvider/create", {
      name: "BadEnv",
      protocol: "openai-completions",
      baseUrl: BASE,
      apiKeyEnv: "123-BAD",
    }),
    INVALID,
  );
  assert.equal(
    h.call("model/create", {
      providerId: relay.id,
      modelId: "bad-url",
      baseUrl: "https://a.example.com/v1?x=1",
    }),
    INVALID,
  );
});

test("exportConfig produces zero-secret JSON and importConfig merges idempotently", async (t) => {
  const h = await mount(t);
  const p = await h.models.createProvider({
    name: "Primary",
    protocol: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    apiKey: KEY,
    apiKeyEnv: "PRIMARY_KEY",
    authMode: "bearer",
    cacheRetention: "long",
    headers: { "X-Org": "team" },
    compat: { supportsStore: false },
    proxy: { mode: "direct" },
  });
  h.models.createModel({
    providerId: p.id,
    modelId: "claude-sonnet-4-5",
    name: "Claude Sonnet",
    protocol: "anthropic-messages",
    input: ["text", "image"],
    compat: { forceAdaptiveThinking: true },
  });

  const exported = (await h.call("modelProvider/exportConfig", {})) as {
    config: import("./protocol.ts").ExportedModelsConfig;
  };
  assert.equal(exported.config.version, 1);
  assert.equal(exported.config.providers.length, 1);
  assert.ok(!JSON.stringify(exported.config).includes(KEY));
  assert.equal(exported.config.providers[0]?.apiKeyEnv, "PRIMARY_KEY");
  assert.equal(exported.config.providers[0]?.models[0]?.protocol, "anthropic-messages");

  // Re-importing the exact export into the same store skips existing models and preserves the local key.
  const sameMerge = (await h.call("modelProvider/importConfig", { config: exported.config })) as {
    importedProviders: number;
    importedModels: number;
    skippedModels: number;
    needsApiKeyCount: number;
  };
  assert.deepEqual(sameMerge, { importedProviders: 0, importedModels: 0, skippedModels: 1, needsApiKeyCount: 0 });
  assert.equal(h.models.getProvider(p.id)?.apiKey.set, true);

  // Importing into a fresh store recreates providers/models without secrets and reports needsApiKeyCount.
  const fresh = await mount(t);
  const imported = (await fresh.call("modelProvider/importConfig", { config: exported.config })) as {
    importedProviders: number;
    importedModels: number;
    skippedModels: number;
    needsApiKeyCount: number;
  };
  assert.deepEqual(imported, { importedProviders: 1, importedModels: 1, skippedModels: 0, needsApiKeyCount: 1 });
  const [restored] = fresh.models.listProviders();
  assert.ok(restored !== undefined);
  assert.equal(restored.name, "Primary");
  assert.equal(restored.apiKey.set, false);
  assert.equal(restored.apiKey.envVar, "PRIMARY_KEY");
  assert.equal(restored.authMode, "bearer");
  assert.equal(restored.cacheRetention, "long");
  assert.equal(restored.models[0]?.protocol, "anthropic-messages");
  assert.deepEqual(restored.models[0]?.input, ["text", "image"]);
});

test("multi-protocol models, on-demand revealApiKey, remote gateway metadata, and export/import protocols", async (t) => {
  const { resolveModelProtocols } = await import("./endpoint.ts");
  assert.deepEqual(resolveModelProtocols("openai-completions", { protocol: null, protocols: null }), {
    supported: ["openai-completions"],
    defaultProtocol: "openai-completions",
  });
  assert.deepEqual(
    resolveModelProtocols("openai-completions", {
      protocol: "anthropic-messages",
      protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
    }),
    {
      supported: ["openai-completions", "anthropic-messages", "google-generative-ai"],
      defaultProtocol: "anthropic-messages",
    },
  );

  const h = await mount(t);
  const adapter = fakeAdapter({
    listRemoteModels: async () => [
      {
        modelId: "my-custom-alias",
        name: "My Custom Alias",
        protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
        ownedBy: "anthropic",
      },
    ],
  });
  h.models.registerAdapter(adapter);

  const relay = await h.models.createProvider({
    name: "Relay",
    protocol: "openai-completions",
    baseUrl: "https://relay.example.com/v1",
    apiKey: KEY,
  });

  // On-demand revealApiKey decrypts the saved key via RPC, and returns null when no local key is stored.
  assert.deepEqual(await h.call("modelProvider/revealApiKey", { providerId: relay.id }), { apiKey: KEY });
  const envOnly = await h.models.createProvider({
    name: "EnvOnly",
    protocol: "openai-completions",
    baseUrl: "https://env.example.com/v1",
    apiKeyEnv: "SOME_ENV_VAR",
  });
  assert.deepEqual(await h.call("modelProvider/revealApiKey", { providerId: envOnly.id }), { apiKey: null });
  const missingProvider = newId("mpr");
  await assert.rejects(
    Promise.resolve(h.call("modelProvider/revealApiKey", { providerId: missingProvider })),
    rejectsWith("model_provider.not_found", { providerId: missingProvider }),
  );

  // listRemoteModels forwards gateway-advertised protocols & ownedBy intact.
  const listed = await h.models.listRemoteModels({
    providerId: relay.id,
    protocol: relay.protocol,
    baseUrl: relay.baseUrl,
  });
  assert.equal(listed.type, "ok");
  if (listed.type === "ok") {
    assert.deepEqual(listed.models[0]?.protocols, ["openai-completions", "anthropic-messages", "google-generative-ai"]);
    assert.equal(listed.models[0]?.ownedBy, "anthropic");
  }

  // Model with 3 protocols: default is anthropic-messages, and stream/checkModel honor request.protocol.
  const multi = h.models.createModel({
    providerId: relay.id,
    modelId: "my-custom-alias",
    protocol: "anthropic-messages",
    protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
  });
  assert.equal(multi.protocol, "anthropic-messages");
  assert.deepEqual(multi.protocols, ["openai-completions", "anthropic-messages", "google-generative-ai"]);

  // Default protocol without override -> anthropic-messages at https://relay.example.com.
  await collect(h.models.stream(request(multi.id), new AbortController().signal));
  assert.equal(adapter.calls.at(-1)?.endpoint.protocol, "anthropic-messages");
  assert.equal(adapter.calls.at(-1)?.endpoint.baseUrl, "https://relay.example.com");

  // Explicit override -> google-generative-ai at https://relay.example.com/v1beta.
  await collect(
    h.models.stream({ ...request(multi.id), protocol: "google-generative-ai" }, new AbortController().signal),
  );
  assert.equal(adapter.calls.at(-1)?.endpoint.protocol, "google-generative-ai");
  assert.equal(adapter.calls.at(-1)?.endpoint.baseUrl, "https://relay.example.com/v1beta");

  // Unsupported protocol override is rejected with model.invalid_request before hitting adapter.
  const countBefore = adapter.calls.length;
  const rejected = endOf(
    await collect(
      h.models.stream({ ...request(multi.id), protocol: "openai-responses" }, new AbortController().signal),
    ),
  );
  assert.equal(rejected.error?.code, "model.invalid_request");
  assert.equal(adapter.calls.length, countBefore);

  // checkModel accepts explicit protocol override and rejects unsupported protocol.
  const checkedGemini = await h.models.checkModel(multi.id, undefined, "google-generative-ai");
  assert.equal(checkedGemini.type, "ok");
  assert.equal(adapter.calls.at(-1)?.endpoint.protocol, "google-generative-ai");
  const checkedBad = await h.models.checkModel(multi.id, undefined, "openai-responses");
  assert.equal(checkedBad.type, "failed");
  if (checkedBad.type === "failed") assert.equal(checkedBad.error.code, "model.invalid_request");

  // exportConfig / importConfig round-trips protocols array without leaking the key.
  const exported = (await h.call("modelProvider/exportConfig", {})) as {
    config: import("./protocol.ts").ExportedModelsConfig;
  };
  const exportedMulti = exported.config.providers.find((p) => p.name === "Relay")?.models[0];
  assert.deepEqual(exportedMulti?.protocols, ["openai-completions", "anthropic-messages", "google-generative-ai"]);
  const fresh = await mount(t);
  await fresh.call("modelProvider/importConfig", { config: exported.config });
  const restoredRelay = fresh.models.listProviders().find((p) => p.name === "Relay");
  assert.deepEqual(restoredRelay?.models[0]?.protocols, [
    "openai-completions",
    "anthropic-messages",
    "google-generative-ai",
  ]);
  assert.equal(restoredRelay?.models[0]?.protocol, "anthropic-messages");
});

test("model/update RPC accepts protocols array and null reset", async (t) => {
  const h = await mount(t);
  const relay = await h.models.createProvider({
    name: "Relay",
    protocol: "openai-completions",
    baseUrl: "https://relay.example.com/v1",
  });
  const created = h.models.createModel({ providerId: relay.id, modelId: "alias-1" });
  const updated = (await h.call("model/update", {
    modelId: created.id,
    revision: created.revision,
    patch: {
      protocol: "anthropic-messages",
      protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
    },
  })) as { model: import("./protocol.ts").Model };
  assert.equal(updated.model.protocol, "anthropic-messages");
  assert.deepEqual(updated.model.protocols, ["openai-completions", "anthropic-messages", "google-generative-ai"]);

  const cleared = (await h.call("model/update", {
    modelId: created.id,
    revision: updated.model.revision,
    patch: { protocol: null, protocols: null },
  })) as { model: import("./protocol.ts").Model };
  assert.equal(cleared.model.protocol, null);
  assert.equal(cleared.model.protocols, null);
});

test("exportConfig strips custom proxy credentials, importConfig distinguishes protocol/fullUrl, and stream redacts proxy password", async (t) => {
  const h = await mount(t);
  const proxySecret = "super-proxy-pass-9876";
  const adapter = fakeAdapter({
    stream: async function* () {
      yield {
        type: "end",
        output: {
          blocks: [],
          outcome: "failed",
          error: {
            code: "model.network",
            message: "Network error",
            rawMessage: `connect failed via http://alice:${proxySecret}@proxy.internal:8080`,
          },
        },
      };
    },
  });
  h.models.registerAdapter(adapter);

  const p1 = await h.models.createProvider({
    name: "Gateway",
    protocol: "openai-completions",
    baseUrl: "https://gw.example.com/v1",
    proxy: { mode: "custom", url: `socks5h://alice:${proxySecret}@proxy.internal:1080` },
  });
  const m1 = h.models.createModel({ providerId: p1.id, modelId: "m-one" });

  // Stream error redacts proxy credentials.
  const failed = endOf(await collect(h.models.stream(request(m1.id), new AbortController().signal)));
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.error?.rawMessage?.includes(proxySecret), false);

  // exportConfig strips username/password from custom proxy URL while keeping scheme/host/port.
  const exported = (await h.call("modelProvider/exportConfig", {})) as {
    config: import("./protocol.ts").ExportedModelsConfig;
  };
  assert.equal(exported.config.providers[0]?.proxy?.mode, "custom");
  if (exported.config.providers[0]?.proxy?.mode === "custom") {
    assert.equal(exported.config.providers[0].proxy.url, "socks5h://proxy.internal:1080");
    assert.equal(exported.config.providers[0].proxy.url.includes(proxySecret), false);
  }

  // importConfig keeps same-name same-URL providers separate when protocol or fullUrl differs.
  const fresh = await mount(t);
  await fresh.models.createProvider({
    name: "Gateway",
    protocol: "anthropic-messages",
    baseUrl: "https://gw.example.com/v1",
  });
  const merged = (await fresh.call("modelProvider/importConfig", { config: exported.config })) as {
    importedProviders: number;
    importedModels: number;
  };
  assert.equal(merged.importedProviders, 1);
  assert.equal(merged.importedModels, 1);
  assert.equal(fresh.models.listProviders().length, 2);
});

test("transient platform.unavailable during credential probe does not mark provider apiKey as unreadable", async (t) => {
  const h = await mount(t);
  const p = await h.models.createProvider({
    name: "Transient",
    protocol: "openai-completions",
    baseUrl: "https://t.example.com/v1",
    apiKey: KEY,
  });
  h.credentials.fail.get = new SokamiError("platform.unavailable", "safeStorage temporarily unavailable");
  const list = (await h.call("modelProvider/list", {})) as { providers: ModelProvider[] };
  const found = list.providers.find((entry) => entry.id === p.id);
  assert.equal(found?.apiKey.set, true);
  assert.equal(found?.apiKey.unreadable, false);

  // Permanent credential.unreadable still flags unreadable=true.
  h.credentials.fail.get = new SokamiError("credential.unreadable", "cipher corrupted");
  const after = (await h.call("modelProvider/list", {})) as { providers: ModelProvider[] };
  assert.equal(after.providers.find((entry) => entry.id === p.id)?.apiKey.unreadable, true);
});

test("stream attaches monotonic ModelTiming (durationMs, ttftMs, decodeMs) and isolates retry backoff", async (t) => {
  const { createRequests } = await import("./requests.ts");
  const { createAdapterRegistry } = await import("./adapter.ts");
  const h = await mount(t);
  const { provider, model } = await providerWithModel(h);
  const registry = createAdapterRegistry();

  let fakeNow = 1000;
  let attempts = 0;
  registry.register(
    fakeAdapter({
      async *stream() {
        attempts += 1;
        yield { type: "start" };
        if (attempts === 1) {
          fakeNow += 300;
          yield {
            type: "end",
            output: {
              blocks: [],
              outcome: "failed",
              error: { code: "model.rate_limited", message: "Provider rate limit reached" },
            },
          };
          return;
        }
        // Final attempt: 450ms TTFT, then 1200ms decode.
        fakeNow += 450;
        yield { type: "text.delta", index: 0, text: "hello" };
        fakeNow += 1200;
        yield { type: "block.end", index: 0, block: { type: "text", text: "hello" } };
        yield {
          type: "end",
          output: {
            blocks: [{ type: "text", text: "hello" }],
            outcome: "completed",
            usage: { inputTokens: 100, outputTokens: 240, cacheReadTokens: 0, cacheWriteTokens: 0 },
          },
        };
      },
    }),
  );

  const unloaded = new AbortController();
  const requests = createRequests({
    store: {
      getModel: (id: ModelId) => (id === model.id ? model : undefined),
      getProviderRecord: (id: ModelProviderId) => (id === provider.id ? { provider, credentialId: null } : undefined),
      markCredentialReadable: () => {},
      markCredentialUnreadable: () => {},
    } as never,
    adapters: registry,
    credentials: { get: () => Promise.resolve(KEY) },
    timeouts: { streamIdleTimeoutMs: 10_000, abortGraceMs: 1_000, checkTimeoutMs: 5_000, listTimeoutMs: 5_000 },
    clock: () => fakeNow,
    now: () => fakeNow,
    retryPolicy: () => ({ maxAttempts: 2, strategy: "fixed", baseDelayMs: 5000 }),
    sleep: async (ms) => {
      fakeNow += ms;
      return true;
    },
    unloaded: unloaded.signal,
    error: () => {},
  });

  const events = await collect(requests.stream(request(model.id), new AbortController().signal));
  const out = endOf(events);
  assert.equal(attempts, 2);
  assert.equal(out.outcome, "completed");
  // Backoff (5000ms) and first failed attempt (300ms) must NOT pollute final attempt timing!
  assert.deepEqual(out.timing, { durationMs: 1650, ttftMs: 450, decodeMs: 1200 });
});

test("model/setDefault validates the complete current selection and clears the entire group on deletion", async (t) => {
  const h = await mount(t);
  const { provider } = await providerWithModel(h);
  const model = h.models.createModel({
    providerId: provider.id,
    modelId: "multi",
    protocols: ["openai-completions", "openai-responses"],
    reasoningLevels: ["high"],
  });
  const selected = { modelId: model.id, protocol: "openai-responses", reasoning: "high" };
  const defaults = () =>
    ["models.defaultModel", "models.defaultProtocol", "models.defaultReasoning"].map((key) =>
      h.settings.values.get(key),
    );
  assert.equal(h.call("model/setDefault", { modelId: model.id }), INVALID);
  assert.deepEqual(h.call("model/setDefault", selected), {});
  assert.deepEqual(defaults(), [model.id, "openai-responses", "high"]);
  assert.throws(() => h.call("model/setDefault", { ...selected, protocol: "anthropic-messages" }), {
    code: "model.protocol_unsupported",
  });
  assert.throws(() => h.call("model/setDefault", { ...selected, reasoning: "low" }), {
    code: "model.reasoning_unsupported",
  });
  assert.deepEqual(defaults(), [model.id, "openai-responses", "high"]);
  h.models.deleteModel(model.id);
  assert.deepEqual(defaults(), [null, null, "off"]);
  assert.throws(() => h.call("model/setDefault", selected), { code: "model.not_found" });
});

test("F-P1-18 & F-P1-19: exportConfig omits secret headers without placeholders and modelProvider/check redacts probeConnection errors", async (t) => {
  const h = await mount(t);
  await h.models.createProvider({
    name: "Gateway",
    protocol: "openai-completions",
    baseUrl: "https://gateway.example.com/v1",
    apiKey: KEY,
    headers: {
      Authorization: "Bearer sk-gateway-secret-1234567890",
      "X-API-Key": "secret-header-key",
      "CF-Access-Client-Secret": "cf-secret-token",
      Cookie: "session=abc123",
      "X-Custom-Bearer": "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "HTTP-Referer": "https://sokami.dev",
      "X-Title": "Sokami",
    },
  });

  const exported = (await h.call("modelProvider/exportConfig", {})) as {
    config: import("./protocol.ts").ExportedModelsConfig;
  };
  const exportedHeaders = exported.config.providers[0]?.headers ?? {};
  assert.deepEqual(exportedHeaders, {
    "HTTP-Referer": "https://sokami.dev",
    "X-Title": "Sokami",
  });
  const dumped = JSON.stringify(exported.config);
  assert.equal(dumped.includes("sk-gateway-secret"), false);
  assert.equal(dumped.includes("secret-header-key"), false);
  assert.equal(dumped.includes("cf-secret-token"), false);
  assert.equal(
    dumped.includes("[REDACTED]"),
    false,
    "exportConfig must omit secret headers instead of emitting placeholders",
  );

  // Round-trip import into fresh harness preserves non-secret headers and creates no placeholder headers.
  const imported = (await h.call("modelProvider/importConfig", {
    config: {
      ...exported.config,
      providers: exported.config.providers.map((p) => ({
        ...p,
        name: `${p.name} Copy`,
        baseUrl: "https://gateway2.example.com/v1",
      })),
    },
  })) as { importedProviders: number };
  assert.equal(imported.importedProviders, 1);

  // F-P1-19: `modelProvider/check` fallback `probeConnection` error MUST pass through `redactError(..., secrets)`.
  const { createRequests } = await import("./requests.ts");
  const { createAdapterRegistry } = await import("./adapter.ts");
  const { ModelErrorCode } = await import("./protocol.ts");
  const secretToken = "sk-live-secret-9876543210abcdef987654";
  const customHeaderSecret = "corp-gw-secret-value-xyz";
  const registry = createAdapterRegistry();
  let probeCalled = false;
  registry.register({
    ...fakeAdapter({
      listRemoteModels: async () => {
        throw new SokamiError(ModelErrorCode.notFound, "not found", { details: { rawMessage: "404: no /models" } });
      },
    }),
    probeConnection: async () => {
      probeCalled = true;
      throw new SokamiError(ModelErrorCode.unauthorized, "auth failed", {
        details: { rawMessage: `401: invalid Bearer ${secretToken} and header ${customHeaderSecret}` },
      });
    },
  });
  const requests = createRequests({
    store: {
      getModel: () => undefined,
      getProviderRecord: () => undefined,
      markCredentialReadable: () => {},
      markCredentialUnreadable: () => {},
    } as never,
    adapters: registry,
    credentials: { get: () => Promise.resolve(secretToken) },
    timeouts: { streamIdleTimeoutMs: 10_000, abortGraceMs: 1_000, checkTimeoutMs: 5_000, listTimeoutMs: 5_000 },
    clock: () => 0,
    now: () => 0,
    retryPolicy: () => ({ maxAttempts: 1, strategy: "fixed", baseDelayMs: 0 }),
    sleep: async () => true,
    unloaded: new AbortController().signal,
    error: () => {},
  });
  const checkRes = await requests.check({
    protocol: "anthropic-messages",
    baseUrl: "https://gw.example.com/v1",
    apiKey: secretToken,
    headers: { "X-Corp-Token": customHeaderSecret },
  });
  assert.equal(probeCalled, true);
  assert.equal(checkRes.type, "failed");
  if (checkRes.type === "failed") {
    const msg = `${checkRes.error.message} ${checkRes.error.rawMessage ?? ""}`;
    assert.equal(msg.includes(secretToken), false, "probeConnection error must redact API key");
    assert.equal(msg.includes(customHeaderSecret), false, "probeConnection error must redact custom header secrets");
    assert.match(msg, /\[REDACTED\]/);
  }
});
