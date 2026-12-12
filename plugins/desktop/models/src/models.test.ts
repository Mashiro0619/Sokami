// Tests for the data layer of the desktop plugin `models`: the mirror, the form functions, the error words, the
// batch add, the view store and the commands. The Host and the settings are fakes.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type ModelId, type ModelProviderId, newId, type SessionId } from "@sokami/contracts";
import type { Model, ModelProvider, ReasoningLevel, RemoteModel } from "@sokami/host-models/protocol";
import { CONNECTION_CLOSED, REQUEST_CANCELLED, RPC_CODE, RpcError } from "@sokami/rpc";
import { createModelsCommands, SAVED_NOTICE_MS } from "./commands.ts";
import {
  batchItemOutcome,
  classifiedNotice,
  modelFailure,
  removeModelOutcome,
  removeProviderOutcome,
  requestRejection,
  saveFailure,
} from "./errors.ts";
import {
  checkDraft,
  conflictFields,
  type DefaultNames,
  formFromProvider,
  isDirty,
  isNewProviderFormDirty,
  newProviderForm,
  type ProviderForm,
  providerInput,
  providerPatch,
  remoteDraft,
  shouldWarnCrossProtocolCache,
  urlWarnings,
  validateProviderForm,
} from "./form.ts";
import { firstCharacter, formatCapacity, hostOf, sortLevels } from "./format.ts";
import { createModelsModel } from "./model.ts";
import { formFromModel, modelFormDirty, newModelForm, validateAdd, validateEdit } from "./model-form.ts";
import {
  deselectVisible,
  matchesWords,
  pendingSelection,
  runBatch,
  searchWords,
  selectVisible,
  visibleRemote,
} from "./remote.ts";
import type { ModelSelection } from "./selection.ts";
import { createModelsViewStore, formStateOf, hasUnsavedChanges } from "./view-store.ts";

const NAMES: DefaultNames = {
  "openai-completions": "OpenAI 兼容服务",
  "openai-responses": "OpenAI Responses 服务",
  "anthropic-messages": "Anthropic 兼容服务",
  "google-generative-ai": "Google Gemini 服务",
};

let clock = 1000;
function aModel(providerId: ModelProviderId, modelId: string, change: Partial<Model> = {}): Model {
  clock += 1;
  return {
    id: newId("mdl", clock),
    providerId,
    modelId,
    name: modelId,
    protocol: null,
    protocols: null,
    baseUrl: null,
    fullUrl: false,
    contextWindow: 128000,
    maxOutputTokens: 8192,
    reasoningLevels: [],
    reasoningOffParam: null,
    input: ["text"],
    compat: null,
    authMode: null,
    cacheRetention: null,
    revision: "1",
    createdAt: clock,
    updatedAt: clock,
    ...change,
  };
}

function aProvider(name: string, modelIds: string[] = [], change: Partial<ModelProvider> = {}): ModelProvider {
  clock += 1;
  const id = newId("mpr", clock);
  const createdAt = clock;
  return {
    id,
    name,
    protocol: "openai-completions",
    baseUrl: "https://gw.example.com/v1",
    fullUrl: false,
    apiKey: { set: false, hint: null, envVar: null, envSet: false, unreadable: false },
    authMode: "default",
    cacheRetention: "short",
    headers: {},
    compat: null,
    proxy: { mode: "inherit" },
    revision: "1",
    createdAt,
    updatedAt: createdAt,
    models: modelIds.map((modelId) => aModel(id, modelId)),
    ...change,
  };
}

function failure(code: string, details?: Record<string, string>): RpcError {
  return new RpcError(
    RPC_CODE.application,
    `failed with ${code}`,
    details === undefined ? { code } : { code, details },
  );
}
const closed = (): RpcError => failure(CONNECTION_CLOSED);
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Pending {
  method: string;
  params: unknown;
  signal: AbortSignal | undefined;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

function setup() {
  /** Requests that were sent and not answered yet, oldest first. */
  const pending: Pending[] = [];
  const sent: { method: string; params: unknown }[] = [];
  const logs: { level: "warn" | "error"; message: string }[] = [];
  const env = {
    connected: true,
    defaultModel: undefined as ModelId | null | undefined,
    defaultReasoning: undefined as ReasoningLevel | undefined,
    settingsOpened: 0,
    defaultProtocol: undefined as ModelSelection["protocol"],
    /** What the session summaries record. */
    sessions: new Map<SessionId, ModelSelection>(),
  };
  const timers: { run(): void; ms: number; cancelled: boolean }[] = [];
  const model = createModelsModel({
    request: (method, params, options) => {
      sent.push({ method, params });
      if (!env.connected) return Promise.reject(closed());
      return new Promise((resolve, reject) => {
        const item: Pending = {
          method,
          params,
          signal: options?.signal,
          resolve: resolve as (value: unknown) => void,
          reject,
        };
        pending.push(item);
        // What `ctx.host` does with an aborted signal.
        options?.signal?.addEventListener("abort", () => {
          const index = pending.indexOf(item);
          if (index !== -1) pending.splice(index, 1);
          reject(failure(REQUEST_CANCELLED));
        });
      });
    },
    defaultModel: () => env.defaultModel,
    defaultReasoning: () => env.defaultReasoning,
    defaultProtocol: () => env.defaultProtocol,
    sessionSelection: (id) => env.sessions.get(id),
    logWarn: (message) => logs.push({ level: "warn", message }),
    logError: (message) => logs.push({ level: "error", message }),
  });
  const take = (method: string): Pending => {
    const index = pending.findIndex((item) => item.method === method);
    assert.notEqual(index, -1, `no pending ${method}`);
    const [item] = pending.splice(index, 1);
    assert.ok(item);
    return item;
  };
  /** Answers the oldest request of `method`. */
  const answer = async (method: string, result: unknown): Promise<Pending> => {
    const item = take(method);
    item.resolve(result);
    await settle();
    return item;
  };
  const reject = async (method: string, error: unknown): Promise<void> => {
    take(method).reject(error);
    await settle();
  };
  /** Reads a configuration into the mirror. */
  const load = async (providers: ModelProvider[]): Promise<void> => {
    void model.reload();
    await answer("modelProvider/list", { providers });
  };
  const store = createModelsViewStore();
  const commands = createModelsCommands({
    model,
    store,
    connected: () => env.connected,
    names: () => NAMES,
    openSettingsPage: () => {
      env.settingsOpened += 1;
    },
    later: (run, ms) => {
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  model.providersSource.subscribe(() => commands.sync());
  model.stateSource.subscribe(() => commands.sync());
  return { model, store, commands, pending, sent, logs, env, timers, answer, reject, load, take };
}

function edited(provider: ModelProvider, change: Partial<ProviderForm>): ProviderForm {
  return { ...formFromProvider(provider), ...change };
}

function valid(form: ProviderForm, scope: "save" | "check" = "save") {
  const result = validateProviderForm(form, NAMES, scope);
  assert.ok(result.ok, JSON.stringify(result));
  return result.values;
}

// ---- The mirror ----

test("mirror: the four notifications", async () => {
  const h = setup();
  const a = aProvider("A", ["a1"]);
  await h.load([a]);
  const b = aProvider("B");
  h.model.applyProviderUpdated(b);
  assert.deepEqual(
    h.model.providers().map((item) => item.name),
    ["A", "B"],
  );
  const b1 = aModel(b.id, "b1");
  h.model.applyModelUpdated(b1);
  assert.deepEqual(
    h.model.models().map((item) => item.modelId),
    ["a1", "b1"],
  );
  h.model.applyModelUpdated({ ...b1, name: "B one", revision: "2" });
  assert.equal(h.model.getModel(b1.id)?.name, "B one");
  h.model.applyModelRemoved(b.id, b1.id);
  assert.equal(h.model.getModel(b1.id), undefined);
  h.model.applyProviderUpdated({ ...a, name: "A2", revision: "2", models: [] });
  assert.equal(h.model.getProvider(a.id)?.name, "A2");
  assert.equal(h.model.models().length, 0, "the provider is replaced with its models");
  h.model.applyProviderRemoved(a.id);
  assert.deepEqual(
    h.model.providers().map((item) => item.name),
    ["B"],
  );
});

test("mirror: a removed provider takes its models along", async () => {
  const h = setup();
  const a = aProvider("A", ["a1", "a2"]);
  const b = aProvider("B", ["b1"]);
  await h.load([a, b]);
  h.model.applyProviderRemoved(a.id);
  assert.deepEqual(
    h.model.models().map((item) => item.modelId),
    ["b1"],
  );
});

test("mirror: new objects are sorted in by createdAt, then id", async () => {
  const h = setup();
  const late = aProvider("late", [], { createdAt: 500 });
  const early = aProvider("early", [], { createdAt: 100 });
  await h.load([late]);
  h.model.applyProviderUpdated(early);
  const twin = { ...aProvider("twin"), createdAt: 100 };
  h.model.applyProviderUpdated(twin);
  const expected = [early, twin].sort((x, y) => (x.id < y.id ? -1 : 1)).map((item) => item.name);
  assert.deepEqual(
    h.model.providers().map((item) => item.name),
    [...expected, "late"],
  );
  const second = aModel(late.id, "second", { createdAt: 20 });
  const first = aModel(late.id, "first", { createdAt: 10 });
  h.model.applyModelUpdated(second);
  h.model.applyModelUpdated(first);
  assert.deepEqual(
    h.model.getProvider(late.id)?.models.map((item) => item.modelId),
    ["first", "second"],
  );
});

test("mirror: a response and its notification do not duplicate, in either order", async () => {
  const h = setup();
  await h.load([]);
  const created = aProvider("New");
  const creating = h.model.createProvider({ name: "New", protocol: "openai-completions", baseUrl: created.baseUrl });
  h.model.applyProviderUpdated(structuredClone(created));
  await h.answer("modelProvider/create", { provider: structuredClone(created) });
  assert.equal((await creating).id, created.id);
  assert.equal(h.model.providers().length, 1);
  assert.equal(await creating, h.model.getProvider(created.id), "the caller gets the mirror's object");

  const m = aModel(created.id, "m1");
  const adding = h.model.createModel({ providerId: created.id, modelId: "m1" });
  await h.answer("model/create", { model: structuredClone(m) });
  h.model.applyModelUpdated(structuredClone(m));
  await adding;
  assert.equal(h.model.models().length, 1);
});

test("mirror: unchanged objects keep their identity", async () => {
  const h = setup();
  const a = aProvider("A", ["a1", "a2"]);
  const b = aProvider("B", ["b1"]);
  await h.load([a, b]);
  const before = h.model.providers();
  const [a0, b0] = before;
  let changes = 0;
  h.model.providersSource.subscribe(() => {
    changes += 1;
  });
  h.model.applyProviderUpdated(structuredClone(a));
  h.model.applyModelUpdated(structuredClone(a.models[0] ?? aModel(a.id, "x")));
  await h.load([structuredClone(a), structuredClone(b)]);
  assert.equal(h.model.providers(), before);
  assert.equal(changes, 0);

  const a1 = a.models[0];
  assert.ok(a1);
  h.model.applyModelUpdated({ ...a1, name: "renamed", revision: "2" });
  const after = h.model.providers();
  assert.notEqual(after, before);
  assert.notEqual(after[0], a0);
  assert.equal(after[1], b0, "the other provider is the same object");
  assert.equal(after[0]?.models[1], a0?.models[1], "the other model is the same object");
  assert.equal(h.model.models(), h.model.models(), "the flat list is stable between changes");
});

test("status: loading, ready, error and back", async () => {
  const h = setup();
  assert.equal(h.model.stateSource.getSnapshot().status, "loading");
  const first = h.model.reload();
  await h.reject("modelProvider/list", failure("storage.failed"));
  await first;
  const failed = h.model.stateSource.getSnapshot();
  assert.equal(failed.status, "error");
  assert.equal(failed.error?.data?.code, "storage.failed");
  assert.deepEqual(h.logs, [{ level: "error", message: "model list load failed" }]);

  void h.model.reload();
  assert.deepEqual(h.model.stateSource.getSnapshot(), { status: "loading", error: null });
  await h.answer("modelProvider/list", { providers: [aProvider("A")] });
  assert.equal(h.model.stateSource.getSnapshot().status, "ready");

  // Ready is never left: a failed reread keeps the content and only warns.
  const again = h.model.reload();
  assert.equal(h.model.stateSource.getSnapshot().status, "ready");
  await h.reject("modelProvider/list", failure("storage.failed"));
  await again;
  assert.equal(h.model.stateSource.getSnapshot().status, "ready");
  assert.equal(h.model.providers().length, 1);
  assert.equal(h.logs.at(-1)?.level, "warn");
});

test("status: a closed connection changes nothing", async () => {
  const h = setup();
  h.env.connected = false;
  await h.model.reload();
  assert.deepEqual(h.model.stateSource.getSnapshot(), { status: "loading", error: null });
  assert.equal(h.logs.length, 0);
});

test("status: one request while a read runs; an earlier read that arrives late is dropped", async () => {
  const h = setup();
  const one = h.model.reload();
  const two = h.model.reload();
  assert.equal(one, two);
  assert.equal(h.pending.length, 1);

  // A handshake starts a read of its own; the older one is answered last and ignored.
  void h.model.readAfterConnect();
  assert.equal(h.pending.length, 2);
  const [older, newer] = h.pending.splice(0, 2);
  newer?.resolve({ providers: [aProvider("new")] });
  await settle();
  older?.resolve({ providers: [aProvider("old")] });
  await settle();
  assert.deepEqual(
    h.model.providers().map((item) => item.name),
    ["new"],
  );
});

test("write methods: a failure rejects with the RpcError and leaves the mirror alone", async () => {
  const h = setup();
  const a = aProvider("A", ["a1"]);
  await h.load([a]);
  const before = h.model.providers();
  const error = failure("model_provider.not_found");
  const caught = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => undefined,
      (thrown) => thrown,
    );
  const updating = caught(h.model.updateProvider(a.id, "1", { name: "x" }));
  await h.reject("modelProvider/update", error);
  assert.equal(await updating, error);
  const deleting = caught(h.model.deleteModel(a.models[0]?.id ?? ("mdl_x" as ModelId)));
  await h.reject("model/delete", error);
  assert.equal(await deleting, error);
  assert.equal(h.model.providers(), before);

  h.env.connected = false;
  await assert.rejects(h.model.createProvider({ name: "n", protocol: "openai-completions", baseUrl: "https://x" }), {
    data: { code: CONNECTION_CLOSED },
  });
});

test("write methods: a conflict rereads the mirror first unless it already has that revision", async () => {
  const h = setup();
  const a = aProvider("A", ["a1"]);
  await h.load([a]);

  // The mirror is behind: the rejection waits for the read.
  let rejected = false;
  const stale = h.model.updateProvider(a.id, "1", { name: "x" }).catch((error: unknown) => {
    rejected = true;
    return error;
  });
  await h.reject("modelProvider/update", failure("model_provider.conflict", { revision: "2" }));
  assert.equal(rejected, false);
  await h.answer("modelProvider/list", { providers: [{ ...a, name: "theirs", revision: "2" }] });
  assert.equal(rejected, true);
  assert.equal(((await stale) as RpcError).data?.code, "model_provider.conflict");
  assert.equal(h.model.getProvider(a.id)?.name, "theirs");

  // The notification of the other change has arrived: no read.
  const lists = h.sent.filter((item) => item.method === "modelProvider/list").length;
  const current = h.model.updateProvider(a.id, "1", { name: "y" }).catch((error: unknown) => error);
  await h.reject("modelProvider/update", failure("model_provider.conflict", { revision: "2" }));
  assert.ok((await current) instanceof RpcError);
  assert.equal(h.sent.filter((item) => item.method === "modelProvider/list").length, lists);

  // The same for a model.
  const m = a.models[0];
  assert.ok(m);
  const model = h.model.updateModel(m.id, "1", { name: "z" }).catch((error: unknown) => error);
  await h.reject("model/update", failure("model.conflict", { revision: "5" }));
  await h.answer("modelProvider/list", { providers: [{ ...a, revision: "2", models: [{ ...m, revision: "5" }] }] });
  assert.ok((await model) instanceof RpcError);
  assert.equal(h.model.getModel(m.id)?.revision, "5");
});

test("check and list: the signal cancels the request; dispose aborts what is under way", async () => {
  const h = setup();
  const controller = new AbortController();
  const draft = { protocol: "openai-completions", baseUrl: "https://x/v1" } as const;
  const checking = h.model.checkProvider(draft, controller.signal);
  controller.abort();
  await assert.rejects(checking, { data: { code: REQUEST_CANCELLED } });
  assert.equal(h.pending.length, 0);

  const listing = h.model.listRemoteModels(draft, new AbortController().signal);
  h.model.dispose();
  await assert.rejects(listing, { data: { code: REQUEST_CANCELLED } });

  const ok = h.model.checkProvider(draft, new AbortController().signal);
  await h.answer("modelProvider/check", { type: "failed", error: { code: "model.network", message: "m" } });
  assert.equal((await ok).type, "failed", "a failed connection is a result");

  const modelAbort = new AbortController();
  const testing = h.model.checkModel(newId("mdl", 99), modelAbort.signal);
  modelAbort.abort();
  await assert.rejects(testing, { data: { code: REQUEST_CANCELLED } });
  const modelOk = h.model.checkModel(newId("mdl", 100), new AbortController().signal);
  await h.answer("model/check", { type: "ok", via: "request", latencyMs: 42 });
  assert.deepEqual(await modelOk, { type: "ok", via: "request", latencyMs: 42 });
});

test("default selection: the three steps", async () => {
  const h = setup();
  await h.load([]);
  assert.equal(h.model.defaultSelection(), null);

  const a = aProvider("A", ["plain"]);
  const thinker = aModel(a.id, "thinker", { reasoningLevels: ["low", "high"] });
  await h.load([{ ...a, models: [...a.models, thinker] }]);
  const plain = a.models[0];
  assert.ok(plain);
  assert.deepEqual(h.model.defaultSelection(), { modelId: plain.id, reasoning: "off" }, "nothing chosen yet");

  h.env.defaultModel = thinker.id;
  h.env.defaultReasoning = "high";
  assert.deepEqual(h.model.defaultSelection(), { modelId: thinker.id, reasoning: "high" });

  h.env.defaultReasoning = "max";
  assert.deepEqual(h.model.defaultSelection(), { modelId: thinker.id, reasoning: "off" }, "an unsupported level");

  h.env.defaultModel = newId("mdl", 1);
  h.env.defaultReasoning = "high";
  assert.deepEqual(h.model.defaultSelection(), { modelId: plain.id, reasoning: "off" }, "a model that is gone");

  h.env.defaultModel = null;
  assert.equal(h.model.defaultSelection()?.modelId, plain.id);
  assert.equal(
    h.sent.some((item) => item.method.startsWith("settings/")),
    false,
    "the fallback is not written back",
  );
});

test("the selection of a place: the four states", async () => {
  const h = setup();
  const sessionId = newId("ses");
  const target = { kind: "session", sessionId } as const;
  const fresh = { kind: "new", projectId: null } as const;
  const a = aProvider("A", ["plain"]);
  const thinker = aModel(a.id, "thinker", { reasoningLevels: ["low", "high"] });
  const [plain] = a.models;
  assert.ok(plain);
  h.env.sessions.set(sessionId, { modelId: thinker.id, reasoning: "high" });

  // Not read yet: nothing can be said, whatever the session records.
  assert.deepEqual(h.model.selectionFor(target), { state: "none" });
  assert.deepEqual(h.model.selectionFor(fresh), { state: "none" });

  await h.load([]);
  assert.deepEqual(h.model.selectionFor(fresh), { state: "none" });
  assert.deepEqual(h.model.selectionFor(target), { state: "model_missing", protocol: null, reasoning: "high" });

  await h.load([{ ...a, models: [plain, thinker] }]);
  const mirrored = h.model.getModel(thinker.id);
  assert.deepEqual(h.model.selectionFor(target), {
    state: "ok",
    model: mirrored,
    protocol: "openai-completions",
    supportedProtocols: ["openai-completions"],
    reasoning: "high",
  });
  // A new-session place uses the default selection, whatever its project.
  assert.deepEqual(h.model.selectionFor(fresh), {
    state: "ok",
    model: h.model.getModel(plain.id),
    protocol: "openai-completions",
    supportedProtocols: ["openai-completions"],
    reasoning: "off",
  });
  assert.deepEqual(h.model.selectionFor({ kind: "new", projectId: newId("prj") }), h.model.selectionFor(fresh));

  h.env.sessions.set(sessionId, { modelId: thinker.id, reasoning: "max" });
  assert.deepEqual(h.model.selectionFor(target), {
    state: "reasoning_unsupported",
    model: mirrored,
    protocol: "openai-completions",
    supportedProtocols: ["openai-completions"],
    reasoning: "max",
  });
  h.env.sessions.set(sessionId, { modelId: plain.id, reasoning: "off" });
  assert.equal(h.model.selectionFor(target).state, "ok");
  h.env.sessions.set(sessionId, { modelId: plain.id, reasoning: "low" });
  assert.equal(h.model.selectionFor(target).state, "reasoning_unsupported");

  // A session that is not in the list: the same as a new-session place.
  h.env.sessions.delete(sessionId);
  assert.deepEqual(h.model.selectionFor(target), h.model.selectionFor(fresh));
});

test("the selection source: one per place, told when the result changes, the same object when it does not", async () => {
  const h = setup();
  const sessionId = newId("ses");
  const projectId = newId("prj");
  const target = { kind: "session", sessionId } as const;
  const a = aProvider("A", ["plain"]);
  const thinker = aModel(a.id, "thinker", { reasoningLevels: ["high"] });
  const [plain] = a.models;
  assert.ok(plain);
  h.env.sessions.set(sessionId, { modelId: thinker.id, reasoning: "off" });

  const source = h.model.selectionSource(target);
  assert.equal(h.model.selectionSource({ kind: "session", sessionId }), source);
  const inProject = h.model.selectionSource({ kind: "new", projectId });
  assert.equal(h.model.selectionSource({ kind: "new", projectId }), inProject);
  assert.notEqual(h.model.selectionSource({ kind: "new", projectId: null }), inProject);
  assert.notEqual(h.model.selectionSource({ kind: "session", sessionId: newId("ses") }), source);
  let told = 0;
  source.subscribe(() => {
    told += 1;
  });
  let toldNew = 0;
  inProject.subscribe(() => {
    toldNew += 1;
  });
  assert.deepEqual(source.getSnapshot(), { state: "none" });

  // The mirror arrives: both places change by themselves.
  await h.load([{ ...a, models: [plain, thinker] }]);
  assert.equal(source.getSnapshot().state, "ok");
  assert.equal(told, 1);
  assert.equal(toldNew, 1);

  // A read that changes nothing: the same objects, nobody is told.
  const before = source.getSnapshot();
  await h.load([{ ...a, models: [plain, thinker] }]);
  h.model.selectionInputsChanged();
  assert.equal(source.getSnapshot(), before);
  assert.equal(told, 1);

  // The session summary changes.
  h.env.sessions.set(sessionId, { modelId: thinker.id, reasoning: "high" });
  h.model.selectionInputsChanged();
  assert.deepEqual(source.getSnapshot(), {
    state: "ok",
    model: h.model.getModel(thinker.id),
    protocol: "openai-completions",
    supportedProtocols: ["openai-completions"],
    reasoning: "high",
  });
  assert.equal(told, 2);
  assert.equal(toldNew, 1);

  // The default settings change: only the new-session place follows.
  h.env.defaultModel = thinker.id;
  h.env.defaultReasoning = "high";
  h.model.selectionInputsChanged();
  assert.deepEqual(inProject.getSnapshot(), {
    state: "ok",
    model: h.model.getModel(thinker.id),
    protocol: "openai-completions",
    supportedProtocols: ["openai-completions"],
    reasoning: "high",
  });
  assert.equal(toldNew, 2);
  assert.equal(told, 2);

  // The model is removed elsewhere.
  h.model.applyModelRemoved(a.id, thinker.id);
  assert.deepEqual(source.getSnapshot(), { state: "model_missing", protocol: null, reasoning: "high" });
  assert.deepEqual(inProject.getSnapshot(), {
    state: "ok",
    model: h.model.getModel(plain.id),
    protocol: "openai-completions",
    supportedProtocols: ["openai-completions"],
    reasoning: "off",
  });
  assert.equal(told, 3);
  assert.equal(toldNew, 3);
});

// ---- The connection form ----

test("select: the session must succeed before persisting all three defaults in one request", async () => {
  const h = setup();
  const sessionId: SessionId = newId("ses");
  const selection = { modelId: newId("mdl"), protocol: "openai-responses", reasoning: "off" } as const;
  const target = { kind: "session", sessionId } as const;
  const done = h.model.select(target, selection);
  assert.deepEqual(h.sent, [{ method: "session/setModel", params: { sessionId, ...selection } }]);
  await h.answer("session/setModel", { session: {} });
  assert.deepEqual(h.sent[1], { method: "model/setDefault", params: selection });
  await h.answer("model/setDefault", {});
  await done;
});

test("select: a session error prevents a default write, and a failed default leaves the successful session intact", async () => {
  const h = setup();
  const target = { kind: "session", sessionId: newId("ses") } as const;
  const selection = { modelId: newId("mdl"), reasoning: "low" } as const;
  const notFound = failure("model.not_found");
  const refused = assert.rejects(h.model.select(target, selection), (error) => error === notFound);
  await h.reject("session/setModel", notFound);
  await refused;
  assert.equal(h.sent.length, 1);
  const done = h.model.select(target, selection);
  await h.answer("session/setModel", { session: {} });
  await h.reject("model/setDefault", failure("settings.write_failed"));
  await done;
  assert.deepEqual(h.logs, [{ level: "warn", message: "default selection save failed" }]);
  h.logs.length = 0;
  const again = h.model.select(target, selection);
  await h.answer("session/setModel", { session: {} });
  await h.reject("model/setDefault", closed());
  await again;
  assert.deepEqual(h.logs, []);
});

test("select: new session writes one complete default, honors protocol-only changes and rejects an unconfirmed update", async () => {
  const h = setup();
  const target = { kind: "new", projectId: null } as const;
  const modelId = newId("mdl");
  h.env.defaultModel = modelId;
  h.env.defaultProtocol = "openai-responses";
  h.env.defaultReasoning = "off";
  await h.model.select(target, { modelId, protocol: "openai-responses", reasoning: "off" });
  assert.deepEqual(h.sent, []);
  const cleared = h.model.select(target, { modelId, reasoning: "off" });
  assert.deepEqual(h.sent, [{ method: "model/setDefault", params: { modelId, protocol: null, reasoning: "off" } }]);
  await h.answer("model/setDefault", {});
  await cleared;
  const error = failure("settings.write_failed");
  const next = { modelId: newId("mdl"), reasoning: "high", protocol: "openai-completions" } as const;
  const refused = assert.rejects(h.model.select(target, next), (cause) => cause === error);
  await h.reject("model/setDefault", error);
  await refused;
  assert.deepEqual(h.sent[1], { method: "model/setDefault", params: next });
  assert.equal(h.env.defaultModel, modelId);
  assert.equal(h.env.defaultReasoning, "off");
});

test("form: every row of the validation table", () => {
  const base = { ...newProviderForm(), baseUrl: "https://api.example.com/v1" };
  const errorsOf = (change: Partial<ProviderForm>) => {
    const result = validateProviderForm({ ...base, ...change }, NAMES, "save");
    return result.ok ? {} : result.errors;
  };
  assert.deepEqual(errorsOf({}), {});
  assert.equal(errorsOf({ name: "  " }).name, "models.form.error.nameRequired");
  assert.equal(errorsOf({ name: "x".repeat(101) }).name, "models.form.error.nameTooLong");
  assert.equal(errorsOf({ name: ` ${"x".repeat(100)} ` }).name, undefined);
  assert.equal(errorsOf({ baseUrl: " " }).baseUrl, "models.form.error.urlRequired");
  assert.equal(errorsOf({ baseUrl: "api.example.com" }).baseUrl, "models.form.error.urlInvalid");
  assert.equal(errorsOf({ baseUrl: "ftp://example.com" }).baseUrl, "models.form.error.urlInvalid");
  assert.equal(errorsOf({ baseUrl: "https://example.com/v1?a=1" }).baseUrl, "models.form.error.urlQuery");
  assert.equal(errorsOf({ baseUrl: "https://example.com/v1#" }).baseUrl, "models.form.error.urlQuery");
  assert.equal(errorsOf({ baseUrl: "https://u:p@example.com" }).baseUrl, "models.form.error.urlCredentials");
  const key = (value: string) => errorsOf({ apiKey: { mode: "replace", value } }).apiKey;
  assert.equal(key("sk a"), "models.form.error.keyCharacters");
  assert.equal(key("sk-\nabc"), "models.form.error.keyCharacters");
  assert.equal(key("sk-密钥"), "models.form.error.keyCharacters");
  assert.equal(key("  sk-abc  "), undefined);
  const header = (rows: [string, string][]) =>
    errorsOf({ headers: rows.map(([name, value], id) => ({ id, name, value })) });
  assert.equal(header([["", "v"]])["header.0.name"], "models.form.error.headerName");
  assert.equal(header([["X Bad", "v"]])["header.0.name"], "models.form.error.headerName");
  assert.equal(header([["X:Bad", "v"]])["header.0.name"], "models.form.error.headerName");
  assert.equal(
    header([
      ["X-One", "1"],
      ["x-one", "2"],
    ])["header.1.name"],
    "models.form.error.headerDuplicate",
  );
  assert.equal(header([["X-One", "a\nb"]])["header.0.value"], "models.form.error.headerValue");
  assert.equal(header([["X-One", "v".repeat(8193)]])["header.0.value"], "models.form.error.headerValue");
  assert.equal(header([["X-One", "v".repeat(8192)]])["header.0.value"], undefined);
  assert.equal(errorsOf({ compat: "{ nope" }).compat, "models.form.error.compatSyntax");
  assert.equal(errorsOf({ compat: "[1]" }).compat, "models.form.error.compatShape");
  assert.equal(errorsOf({ compat: "3" }).compat, "models.form.error.compatShape");
  assert.equal(errorsOf({ compat: JSON.stringify({ a: "x".repeat(16400) }) }).compat, "models.form.error.compatShape");

  const result = validateProviderForm({ ...base, name: "", baseUrl: "", compat: "x" }, NAMES, "save");
  assert.ok(!result.ok);
  assert.equal(result.first, "name", "the first field with an error, in the order of the form");
  const check = validateProviderForm({ ...base, name: "" }, NAMES, "check");
  assert.ok(check.ok, "checking the connection does not look at the name");
});

test("form: the default name stands in until the name is touched", () => {
  const form = { ...newProviderForm(), baseUrl: "https://api.anthropic.com" };
  assert.equal(valid(form).name, "OpenAI 兼容服务");
  assert.equal(valid({ ...form, protocol: "anthropic-messages" }).name, "Anthropic 兼容服务");
  assert.equal(valid({ ...form, protocol: "anthropic-messages", name: "Mine" }).name, "Mine");
});

test("form: the three hints, none for a local address", () => {
  const messages = (protocol: ProviderForm["protocol"], url: string) =>
    urlWarnings(protocol, url).map((warning) => warning.message);
  assert.deepEqual(messages("openai-completions", "http://gw.example.com/v1"), ["models.form.warnPlainHttp"]);
  for (const local of [
    "http://localhost:11434/v1",
    "http://127.0.0.1:8080/v1",
    "http://127.8.9.1/v1",
    "http://[::1]:1/v1",
  ]) {
    assert.deepEqual(messages("openai-completions", local), [], local);
  }
  assert.deepEqual(urlWarnings("openai-responses", "https://api.openai.com/"), [
    { message: "models.form.warnOpenAiNoPath", params: { url: "https://api.openai.com" } },
  ]);
  assert.deepEqual(messages("openai-completions", "https://api.openai.com/v1"), []);
  assert.deepEqual(messages("anthropic-messages", "https://api.anthropic.com/v1/"), ["models.form.warnAnthropicV1"]);
  assert.deepEqual(messages("anthropic-messages", "https://api.anthropic.com"), []);
  assert.deepEqual(messages("openai-completions", "not a url"), []);
});

test("form: the patch carries only what changed", () => {
  const saved = aProvider("A", [], {
    apiKey: { set: true, hint: "abcd", envVar: null, envSet: false, unreadable: false },
    headers: { "X-One": "1", "X-Two": "2" },
    compat: { a: 1, b: { c: true } },
  });
  const patchOf = (change: Partial<ProviderForm>) => {
    const form = edited(saved, change);
    return providerPatch(valid(form), form.apiKey, saved);
  };
  assert.deepEqual(patchOf({}), {});
  assert.equal(isDirty(formFromProvider(saved), saved), false);
  assert.deepEqual(patchOf({ name: " B " }), { name: "B" });
  assert.deepEqual(patchOf({ protocol: "anthropic-messages", baseUrl: "https://a.example.com" }), {
    protocol: "anthropic-messages",
    baseUrl: "https://a.example.com",
  });
  // The key: untouched, replaced, cleared, and "replace" left blank.
  assert.deepEqual(patchOf({ apiKey: { mode: "replace", value: " sk-new " } }), { apiKey: "sk-new" });
  assert.deepEqual(patchOf({ apiKey: { mode: "clear" } }), { apiKey: null });
  assert.deepEqual(patchOf({ apiKey: { mode: "replace", value: "  " } }), {});
  assert.equal(isDirty(edited(saved, { apiKey: { mode: "replace", value: " " } }), saved), false);
  assert.equal(isDirty(edited(saved, { apiKey: { mode: "clear" } }), saved), true);
  // Headers: any change gives the whole new set.
  const rows = formFromProvider(saved).headers;
  assert.deepEqual(patchOf({ headers: [...rows, { id: 9, name: "X-Three", value: "3" }] }), {
    headers: { "X-One": "1", "X-Two": "2", "X-Three": "3" },
  });
  assert.deepEqual(patchOf({ headers: rows.slice(1) }), { headers: { "X-Two": "2" } });
  assert.deepEqual(patchOf({ headers: rows.map((row) => (row.id === 0 ? { ...row, value: "one" } : row)) }), {
    headers: { "X-One": "one", "X-Two": "2" },
  });
  // Compat: key order and white space are not a change; blank is null.
  assert.deepEqual(patchOf({ compat: '{"b":{"c":true},"a":1}' }), {});
  assert.deepEqual(patchOf({ compat: "  " }), { compat: null });
  assert.deepEqual(patchOf({ compat: '{"a":2}' }), { compat: { a: 2 } });
  assert.equal(isDirty(edited(saved, { compat: "{ broken" }), saved), true);

  const keyless = aProvider("K");
  const form = edited(keyless, { apiKey: { mode: "clear" } });
  assert.deepEqual(providerPatch(valid(form), form.apiKey, keyless), {}, "nothing to clear");
});

test("form: the params of create", () => {
  const form: ProviderForm = {
    ...newProviderForm(),
    name: " Gateway ",
    baseUrl: " https://gw.example.com/v1 ",
    headers: [{ id: 0, name: " X-Org ", value: "acme" }],
  };
  assert.deepEqual(providerInput(valid(form)), {
    name: "Gateway",
    protocol: "openai-completions",
    baseUrl: "https://gw.example.com/v1",
    headers: { "X-Org": "acme" },
    compat: null,
  });
  assert.equal(providerInput(valid({ ...form, apiKey: { mode: "replace", value: "sk-1" } })).apiKey, "sk-1");
});

test("form: the draft of a check, row by row", () => {
  const saved = aProvider("A", [], {
    apiKey: { set: true, hint: "abcd", envVar: null, envSet: false, unreadable: false },
  });
  const draftOf = (form: ProviderForm, base: ModelProvider | null) =>
    checkDraft(valid(form, "check"), form.apiKey, base);
  const untouched = draftOf(formFromProvider(saved), saved);
  assert.equal(untouched.providerId, saved.id);
  assert.equal("apiKey" in untouched, false, "the Host uses the saved key");
  assert.deepEqual(untouched.headers, {});
  assert.equal(untouched.compat, null);
  assert.equal(draftOf(edited(saved, { apiKey: { mode: "replace", value: "sk-new" } }), saved).apiKey, "sk-new");
  assert.equal(draftOf(edited(saved, { apiKey: { mode: "clear" } }), saved).apiKey, null);
  assert.equal("apiKey" in draftOf(edited(saved, { apiKey: { mode: "replace", value: "" } }), saved), false);
  const keyless = aProvider("K");
  assert.equal(draftOf(formFromProvider(keyless), keyless).apiKey, null);
  const adding = draftOf({ ...newProviderForm(), baseUrl: "https://x.example.com/v1" }, null);
  assert.equal("providerId" in adding, false);
  assert.equal(adding.apiKey, null);
  assert.deepEqual(remoteDraft(saved), {
    providerId: saved.id,
    protocol: saved.protocol,
    baseUrl: saved.baseUrl,
    headers: {},
    compat: null,
  });
});

test("form: the fields of a conflict; the key never shows its content", () => {
  const loaded = aProvider("A", [], {
    apiKey: { set: true, hint: "abcd", envVar: null, envSet: false, unreadable: false },
    headers: { "X-One": "1" },
  });
  assert.deepEqual(conflictFields(loaded, { ...loaded, revision: "2" }), []);
  assert.deepEqual(
    conflictFields(loaded, {
      ...loaded,
      name: "B",
      protocol: "openai-responses",
      baseUrl: "https://b.example.com/v1",
      apiKey: { set: true, hint: "wxyz", envVar: null, envSet: false, unreadable: false },
      headers: {},
      compat: { a: 1 },
    }),
    [
      { field: "name", value: "B" },
      { field: "protocol", value: "openai-responses" },
      { field: "baseUrl", value: "https://b.example.com/v1" },
      { field: "apiKey", change: "replaced" },
      { field: "headers", value: {} },
      { field: "compat", value: { a: 1 } },
    ],
  );
  assert.deepEqual(
    conflictFields(loaded, {
      ...loaded,
      apiKey: { set: false, hint: null, envVar: null, envSet: false, unreadable: false },
    }),
    [{ field: "apiKey", change: "cleared" }],
  );
  assert.deepEqual(
    conflictFields(
      { ...loaded, apiKey: { set: false, hint: null, envVar: null, envSet: false, unreadable: false } },
      loaded,
    ),
    [{ field: "apiKey", change: "set" }],
  );
});

// ---- Words ----

test("format: capacities, first characters, hosts, levels", () => {
  assert.deepEqual([999, 1000, 8192, 128000, 1000000, 1500000].map(formatCapacity), [
    "999",
    "1 K",
    "8.2 K",
    "128 K",
    "1 M",
    "1.5 M",
  ]);
  assert.equal(formatCapacity(999_999), "1 M", "never 1000 K");
  assert.equal(formatCapacity(400_000), "400 K");
  assert.equal(firstCharacter("公司网关"), "公");
  assert.equal(firstCharacter(" anthropic"), "a");
  assert.equal(firstCharacter("👩‍💻 dev"), "👩‍💻", "a whole grapheme");
  assert.equal(firstCharacter(""), "");
  assert.equal(hostOf("http://localhost:11434/v1"), "localhost:11434");
  assert.equal(hostOf("nonsense"), "nonsense");
  assert.deepEqual(sortLevels(["max", "low", "high"]), ["low", "high", "max"]);
});

test("errors: saving a provider", () => {
  assert.deepEqual(saveFailure(closed()), { kind: "disconnected" });
  assert.deepEqual(saveFailure(failure("model_provider.conflict")), { kind: "conflict" });
  assert.deepEqual(saveFailure(failure("model_provider.not_found")), { kind: "removed" });
  const rejected = saveFailure(
    new RpcError(RPC_CODE.invalidParams, "Invalid params", { issues: [{ path: "patch.baseUrl", message: "bad" }] }),
  );
  assert.ok(rejected.kind === "error");
  assert.equal(rejected.notice.message, "models.save.rejected");
  assert.equal(rejected.notice.detailsOpen, true);
  assert.match(rejected.notice.details ?? "", /patch\.baseUrl: bad/);
  const other = saveFailure(failure("credentials.unavailable"));
  assert.ok(other.kind === "error");
  assert.equal(other.notice.message, "models.save.failed");
  assert.match(other.notice.details ?? "", /credentials\.unavailable/);
});

test("errors: every classification of a failed check", () => {
  const context = { host: "gw.example.com", sentKey: true };
  const notice = (code: string, extra: Partial<typeof context & { checkModelId: string }> = {}) =>
    classifiedNotice({ code: code as "model.unknown", message: "m", rawMessage: "raw" }, { ...context, ...extra });
  assert.equal(notice("model.unauthorized").message, "models.check.error.unauthorized");
  assert.equal(notice("model.unauthorized", { sentKey: false }).message, "models.check.error.keyRequired");
  assert.equal(notice("model.credential_unavailable").message, "models.check.error.credentialUnavailable");
  assert.equal(notice("model.not_found").message, "models.check.error.notFound");
  assert.deepEqual(notice("model.not_found", { checkModelId: "gpt-x" }), {
    message: "models.check.error.notFoundWithModel",
    params: { modelId: "gpt-x" },
    details: "raw",
  });
  assert.equal(notice("model.rate_limited").message, "models.check.error.rateLimited");
  assert.equal(notice("model.quota_exceeded").message, "models.check.error.quotaExceeded");
  assert.deepEqual(notice("model.network").params, { host: "gw.example.com" });
  assert.equal(notice("model.network").message, "models.check.error.network");
  assert.equal(notice("model.timeout").message, "models.check.error.timeout");
  assert.equal(notice("model.server_error").message, "models.check.error.serverError");
  assert.equal(notice("model.invalid_request").message, "models.check.error.invalidRequest");
  assert.equal(notice("model.invalid_request").detailsOpen, true);
  assert.equal(notice("model.unavailable").message, "models.check.error.unavailable");
  for (const code of ["model.unknown", "model.refused", "model.context_overflow", "model.empty_response"]) {
    assert.equal(notice(code).message, "models.check.error.other", code);
    assert.equal(notice(code).detailsOpen, true);
  }
  assert.equal(classifiedNotice({ code: "model.network", message: "m" }, context).details, null);

  assert.deepEqual(requestRejection(closed()), { kind: "disconnected" });
  assert.deepEqual(requestRejection(failure("model_provider.not_found")), { kind: "removed" });
  assert.deepEqual(requestRejection(failure("model.not_found")), { kind: "removed" });
  const other = requestRejection(failure("boom"));
  assert.ok(other.kind === "error");
  assert.equal(other.notice.message, "models.check.failed");
});

test("errors: models and removals", () => {
  assert.deepEqual(modelFailure(failure("model.invalid_capacity"), "edit"), {
    kind: "field",
    field: "maxOutputTokens",
    message: "models.modelForm.error.outputTooLarge",
  });
  assert.deepEqual(modelFailure(failure("model.duplicate"), "add"), {
    kind: "field",
    field: "modelId",
    message: "models.modelForm.error.duplicate",
  });
  assert.deepEqual(modelFailure(failure("model.conflict"), "edit"), { kind: "conflict" });
  assert.deepEqual(modelFailure(failure("model.not_found"), "edit"), { kind: "removed" });
  assert.deepEqual(modelFailure(failure("model.provider_not_found"), "add"), { kind: "providerRemoved" });
  assert.deepEqual(modelFailure(closed(), "add"), { kind: "disconnected" });
  const add = modelFailure(failure("boom"), "add");
  const edit = modelFailure(failure("boom"), "edit");
  assert.ok(add.kind === "error" && edit.kind === "error");
  assert.equal(add.notice.message, "models.modelForm.addFailed");
  assert.equal(edit.notice.message, "models.modelForm.saveFailed");

  assert.equal(removeModelOutcome(failure("model.not_found")), null);
  assert.equal(removeModelOutcome(closed()), "disconnected");
  assert.deepEqual(removeModelOutcome(failure("boom")), {
    message: "models.removeModel.failed",
    details: "boom: failed with boom",
  });
  assert.equal(removeProviderOutcome(failure("model_provider.not_found")), null);
  assert.equal(removeProviderOutcome(closed()), "disconnected");
  const provider = removeProviderOutcome(failure("boom"));
  assert.ok(provider !== null && provider !== "disconnected");
  assert.equal(provider.message, "models.removeProvider.failed");

  assert.equal(batchItemOutcome(failure("model.duplicate")), "added");
  assert.equal(batchItemOutcome(failure("model.provider_not_found")), "providerRemoved");
  assert.equal(batchItemOutcome(closed()), "disconnected");
  assert.deepEqual(batchItemOutcome(failure("boom")), { failed: "boom: failed with boom" });
});

// ---- The model dialogs ----

test("model form: adding", () => {
  const providerId = newId("mpr", 7);
  const add = (modelId: string, name = "") => validateAdd({ ...newModelForm(), modelId, name }, providerId);
  assert.deepEqual(add(" gpt-5-mini "), { ok: true, input: { providerId, modelId: "gpt-5-mini" } });
  assert.deepEqual(add("gpt-5-mini", " Mini "), {
    ok: true,
    input: { providerId, modelId: "gpt-5-mini", name: "Mini" },
  });
  const empty = add("  ");
  assert.ok(!empty.ok);
  assert.equal(empty.errors.modelId, "models.modelForm.error.idRequired");
  const long = add("x".repeat(201), "n".repeat(201));
  assert.ok(!long.ok);
  assert.deepEqual(long.errors, {
    modelId: "models.modelForm.error.tooLong",
    name: "models.modelForm.error.tooLong",
  });
  assert.equal(long.first, "modelId");
});

test("model form: editing gives a patch of what changed", () => {
  const base = aModel(newId("mpr", 8), "gpt-5-mini", { name: "Mini", reasoningLevels: ["low", "high"] });
  const form = formFromModel(base);
  assert.deepEqual(validateEdit(form, base), { ok: true, patch: {} });
  assert.equal(modelFormDirty(form, base), false);
  assert.deepEqual(validateEdit({ ...form, name: "" }, base), { ok: true, patch: { name: "gpt-5-mini" } });
  assert.deepEqual(validateEdit({ ...form, reasoningLevels: ["high", "low"] }, base), { ok: true, patch: {} });
  assert.deepEqual(
    validateEdit(
      { ...form, modelId: "gpt-5", contextWindow: "400000", maxOutputTokens: "128000", reasoningLevels: [] },
      base,
    ),
    {
      ok: true,
      patch: { modelId: "gpt-5", contextWindow: 400000, maxOutputTokens: 128000, reasoningLevels: [] },
    },
  );
  const errorsOf = (change: Partial<typeof form>) => {
    const result = validateEdit({ ...form, ...change }, base);
    return result.ok ? {} : result.errors;
  };
  assert.equal(errorsOf({ contextWindow: "0" }).contextWindow, "models.modelForm.error.notPositive");
  assert.equal(errorsOf({ contextWindow: "12.5" }).contextWindow, "models.modelForm.error.notPositive");
  assert.equal(errorsOf({ maxOutputTokens: "" }).maxOutputTokens, "models.modelForm.error.notPositive");
  assert.equal(errorsOf({ maxOutputTokens: "128001" }).maxOutputTokens, "models.modelForm.error.outputTooLarge");
  assert.equal(modelFormDirty({ ...form, contextWindow: "x" }, base), true);
});

// ---- Fetching from the service ----

function remote(modelId: string, change: Partial<RemoteModel> = {}): RemoteModel {
  return {
    modelId,
    name: modelId,
    contextWindow: 200000,
    maxOutputTokens: 64000,
    reasoningLevels: [],
    input: ["text"],
    added: false,
    ...change,
  };
}

test("search: every word has to match, in any of the texts, whatever the case", () => {
  assert.deepEqual(searchWords("  GPT  mini "), ["gpt", "mini"]);
  assert.equal(matchesWords(searchWords("gpt gateway"), ["GPT-5 mini", "gpt-5-mini", "Company Gateway"]), true);
  assert.equal(matchesWords(searchWords("gpt claude"), ["GPT-5 mini", "gpt-5-mini", "Company Gateway"]), false);
  assert.equal(matchesWords([], ["anything"]), true);
  const models = [remote("gpt-5"), remote("claude-x", { name: "Claude X" }), remote("gpt-5-mini")];
  assert.deepEqual(
    visibleRemote(models, "GPT").map((model) => model.modelId),
    ["gpt-5", "gpt-5-mini"],
  );
  assert.deepEqual(
    visibleRemote(models, "claude x").map((model) => model.modelId),
    ["claude-x"],
  );
});

test("selection: all and none act on what is visible and not added; hidden ticks stay", () => {
  const models = [remote("gpt-5"), remote("gpt-old", { added: true }), remote("gpt-5-mini"), remote("claude-x")];
  const visible = visibleRemote(models, "gpt");
  assert.deepEqual(selectVisible(["claude-x"], visible, []), ["claude-x", "gpt-5", "gpt-5-mini"]);
  assert.deepEqual(selectVisible([], visible, ["gpt-5"]), ["gpt-5-mini"]);
  assert.deepEqual(deselectVisible(["claude-x", "gpt-5", "gpt-5-mini"], visible, []), ["claude-x"]);
  assert.deepEqual(
    pendingSelection(models, ["gpt-5-mini", "gpt-old", "gpt-5"], ["gpt-5-mini"]).map((model) => model.modelId),
    ["gpt-5"],
    "in the order of the list, without what is added",
  );
});

test("batch: one at a time, in order; duplicates succeed; a failure does not hold up the rest", async () => {
  const providerId = newId("mpr", 9);
  const calls: string[] = [];
  const items: [string, unknown][] = [];
  const progress: number[] = [];
  let running = 0;
  const end = await runBatch({
    providerId,
    models: [remote("a"), remote("b"), remote("c"), remote("d")],
    createModel: async (input) => {
      running += 1;
      assert.equal(running, 1);
      calls.push(input.modelId);
      await settle();
      running -= 1;
      if (input.modelId === "b") throw failure("model.duplicate");
      if (input.modelId === "c") throw failure("boom");
      assert.deepEqual(Object.keys(input).sort(), [
        "contextWindow",
        "maxOutputTokens",
        "modelId",
        "name",
        "providerId",
      ]);
      return aModel(providerId, input.modelId);
    },
    stopped: () => false,
    onProgress: (index) => progress.push(index),
    onItem: (modelId, outcome) => items.push([modelId, outcome]),
  });
  assert.equal(end, "done");
  assert.deepEqual(calls, ["a", "b", "c", "d"]);
  assert.deepEqual(progress, [1, 2, 3, 4]);
  assert.deepEqual(items, [
    ["a", "added"],
    ["b", "added"],
    ["c", { failed: "boom: failed with boom" }],
    ["d", "added"],
  ]);
});

test("batch: stop, a removed provider and a lost connection end it", async () => {
  const providerId = newId("mpr", 10);
  const run = async (failAt: string | null, error: RpcError | null, stopAfter: number) => {
    const calls: string[] = [];
    const end = await runBatch({
      providerId,
      models: [remote("a"), remote("b"), remote("c")],
      createModel: async (input) => {
        calls.push(input.modelId);
        if (input.modelId === failAt && error !== null) throw error;
        return aModel(providerId, input.modelId);
      },
      stopped: () => calls.length >= stopAfter,
      onProgress: () => {},
      onItem: () => {},
    });
    return { end, calls };
  };
  assert.deepEqual(await run(null, null, 1), { end: "stopped", calls: ["a"] });
  assert.deepEqual(await run("b", failure("model.provider_not_found"), 9), {
    end: "providerRemoved",
    calls: ["a", "b"],
  });
  assert.deepEqual(await run("b", closed(), 9), { end: "disconnected", calls: ["a", "b"] });
});

// ---- The view store ----

test("view store: forms are kept per provider, the new one apart", () => {
  const store = createModelsViewStore();
  const a = aProvider("A");
  const b = aProvider("B");
  assert.equal(formStateOf(store.getSnapshot(), a.id, a).form.name, "A", "an untouched provider shows what is saved");
  store.actions.editForm(a.id, a, edited(a, { name: "A2" }));
  store.actions.showNew();
  store.actions.editForm("new", null, { ...newProviderForm(), name: "Draft" });
  store.actions.showList();
  const state = store.getSnapshot();
  assert.equal(state.forms[a.id]?.form.name, "A2");
  assert.equal(state.forms[b.id], undefined);
  assert.equal(state.newForm?.form.name, "Draft");
  assert.equal(hasUnsavedChanges(state, a), true);
  assert.equal(hasUnsavedChanges(state, b), false);

  store.actions.showNew();
  assert.equal(store.getSnapshot().newForm?.form.name, "Draft", "the unsaved new form is the one shown again");
  store.actions.cancelForm("new");
  assert.equal(store.getSnapshot().newForm, null);
  assert.deepEqual(store.getSnapshot().page, { kind: "list" });
  store.actions.showProvider(a.id);
  store.actions.cancelForm(a.id);
  assert.equal(store.getSnapshot().forms[a.id], undefined);
  assert.deepEqual(store.getSnapshot().page, { kind: "provider", providerId: a.id }, "cancel stays on the page");
});

test("view store: operations that change nothing return the same state", () => {
  const store = createModelsViewStore();
  const a = aProvider("A");
  const before = store.getSnapshot();
  store.actions.showList();
  store.actions.closeDialog();
  store.actions.consumeFocus();
  store.actions.cancelForm(a.id);
  store.actions.clearSaved(a.id);
  store.actions.dismissInterrupted();
  store.actions.rebaseForm(a);
  store.actions.saveFailed(a.id, { kind: "conflict" });
  store.actions.checkFinished(a.id, { status: "idle" });
  store.actions.modelCheckFinished(newId("mdl", 1), null);
  store.actions.clearModelChecks([newId("mdl", 1)]);
  store.actions.setFormErrors(a.id, a, {});
  store.actions.patchRemote(1, { query: "x" });
  assert.equal(store.getSnapshot(), before);
});

test("view store: a check result goes when the connection is edited, not when the name is", () => {
  const store = createModelsViewStore();
  const a = aProvider("A");
  store.actions.checkStarted(a.id, a);
  store.actions.checkFinished(a.id, { status: "ok", latencyMs: 12 });
  const form = store.getSnapshot().forms[a.id]?.form;
  assert.ok(form);
  store.actions.editForm(a.id, a, { ...form, name: "renamed" });
  assert.equal(store.getSnapshot().forms[a.id]?.check.status, "ok");
  for (const change of [
    { baseUrl: "https://other.example.com/v1" },
    { protocol: "openai-responses" },
    { apiKey: { mode: "replace", value: "k" } },
    { headers: [{ id: 0, name: "X", value: "1" }] },
    { compat: "{}" },
  ] satisfies Partial<ProviderForm>[]) {
    store.actions.checkStarted(a.id, a);
    store.actions.checkFinished(a.id, { status: "ok", latencyMs: 12 });
    const current = store.getSnapshot().forms[a.id]?.form;
    assert.ok(current);
    store.actions.editForm(a.id, a, { ...current, ...change });
    assert.equal(store.getSnapshot().forms[a.id]?.check.status, "idle", JSON.stringify(change));
  }
});

test("view store: the two times a removed provider's form is cleared", () => {
  const store = createModelsViewStore();
  const a = aProvider("A");
  const b = aProvider("B");
  // Not looking at it: gone at once, changes or not.
  store.actions.editForm(a.id, a, edited(a, { name: "A2" }));
  store.actions.providerRemoved(a.id);
  assert.equal(store.getSnapshot().forms[a.id], undefined);

  // Looking at it without changes: back to the list.
  store.actions.showProvider(b.id);
  store.actions.providerRemoved(b.id);
  assert.deepEqual(store.getSnapshot().page, { kind: "list" });

  // Looking at it with changes: read-only until the page is left.
  store.actions.showProvider(a.id);
  store.actions.editForm(a.id, a, edited(a, { name: "A3" }));
  store.actions.providerRemoved(a.id);
  const kept = store.getSnapshot();
  assert.equal(kept.forms[a.id]?.removed, true);
  assert.deepEqual(kept.page, { kind: "provider", providerId: a.id });
  store.actions.editForm(a.id, a, edited(a, { name: "A4" }));
  assert.equal(store.getSnapshot().forms[a.id]?.form.name, "A3", "read-only");
  store.actions.showList();
  assert.equal(store.getSnapshot().forms[a.id], undefined);

  store.actions.showProvider(a.id);
  store.actions.editForm(a.id, a, edited(a, { name: "A5" }));
  store.actions.providerRemoved(a.id);
  store.actions.leavePage();
  assert.equal(store.getSnapshot().forms[a.id], undefined);
  assert.deepEqual(store.getSnapshot().page, { kind: "list" });
});

test("view store: this page's own removal is not treated as one from elsewhere", () => {
  const store = createModelsViewStore();
  const a = aProvider("A");
  store.actions.showProvider(a.id);
  store.actions.editForm(a.id, a, edited(a, { name: "A2" }));
  store.actions.openDialog({ kind: "removeProvider", providerId: a.id, modelId: null, busy: false, error: null });
  const token = store.getSnapshot().dialogSeq;
  store.actions.patchRemove(token, { busy: true });
  const before = store.getSnapshot();
  store.actions.providerRemoved(a.id);
  assert.equal(store.getSnapshot(), before);
  store.actions.providerDeleted(a.id);
  const after = store.getSnapshot();
  assert.equal(after.forms[a.id], undefined);
  assert.equal(after.dialog, null);
  assert.deepEqual(after.page, { kind: "list" });
});

test("view store: a dialog only hears from the request that belongs to it", () => {
  const store = createModelsViewStore();
  const a = aProvider("A");
  const init = {
    kind: "remote",
    providerId: a.id,
    phase: { status: "loading" },
    query: "",
    selected: [],
    autoMatchProtocol: false,
    added: [],
    failed: {},
    adding: null,
    stopping: false,
    leftover: null,
  } as const;
  store.actions.openDialog(init);
  const first = store.getSnapshot().dialogSeq;
  store.actions.closeDialog();
  store.actions.openDialog(init);
  const second = store.getSnapshot().dialogSeq;
  assert.notEqual(first, second);
  store.actions.patchRemote(first, { query: "late" });
  store.actions.closeDialog(first);
  const dialog = store.getSnapshot().dialog;
  assert.ok(dialog?.kind === "remote");
  assert.equal(dialog.query, "");
  store.actions.remoteItemDone(second, "m1", { failed: "boom" });
  store.actions.remoteItemDone(second, "m1", "added");
  const done = store.getSnapshot().dialog;
  assert.ok(done?.kind === "remote");
  assert.deepEqual(done.added, ["m1"]);
  assert.deepEqual(done.failed, {});
});

// ---- The commands ----

test("commands: both open the settings page first, then change the view", async () => {
  const h = setup();
  const a = aProvider("A");
  await h.load([a]);
  h.commands.openSettings({ providerId: a.id });
  assert.equal(h.env.settingsOpened, 1);
  assert.deepEqual(h.store.getSnapshot().page, { kind: "provider", providerId: a.id });
  h.commands.openSettings({ providerId: newId("mpr", 3) });
  assert.deepEqual(h.store.getSnapshot().page, { kind: "list" }, "a provider that does not exist");
  h.commands.openSettings({ providerId: a.id });
  h.commands.openSettings(undefined);
  assert.deepEqual(h.store.getSnapshot().page, { kind: "list" }, "without an id it is the list");

  h.commands.addProvider();
  assert.equal(h.env.settingsOpened, 5);
  assert.deepEqual(h.store.getSnapshot().page, { kind: "new" });
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "field", field: "name", select: true });
  h.commands.editForm("new", { ...newProviderForm(), baseUrl: "https://kept.example.com/v1" });
  h.commands.showList();
  h.commands.addProvider();
  assert.equal(h.store.getSnapshot().newForm?.form.baseUrl, "https://kept.example.com/v1");

  assert.equal(h.commands.addProviderEnabled(), true);
  h.env.connected = false;
  assert.equal(h.commands.addProviderEnabled(), false);
});

test("commands: an invalid form is not sent; the first bad field gets the focus", async () => {
  const h = setup();
  await h.load([]);
  h.commands.addProvider();
  await h.commands.save("new");
  const state = h.store.getSnapshot();
  assert.equal(state.newForm?.errors.baseUrl, "models.form.error.urlRequired");
  assert.deepEqual(state.pendingFocus, { kind: "field", field: "baseUrl" });
  assert.equal(h.sent.filter((item) => item.method === "modelProvider/create").length, 0);

  // After the field is fixed and loses the focus, its error goes; others are not added.
  h.commands.editForm("new", { ...newProviderForm(), baseUrl: "https://x.example.com/v1", compat: "{" });
  h.commands.revalidate("new");
  assert.deepEqual(h.store.getSnapshot().newForm?.errors, {});
});

test("commands: adding a provider shows it and opens the fetch dialog", async () => {
  const h = setup();
  await h.load([]);
  h.commands.addProvider();
  h.commands.editForm("new", {
    ...newProviderForm(),
    baseUrl: "https://gw.example.com/v1",
    apiKey: { mode: "replace", value: "sk-secret-0123456789" },
  });
  const saving = h.commands.save("new");
  assert.equal(h.store.getSnapshot().newForm?.saving, true);
  const created = aProvider("OpenAI 兼容服务", [], {
    apiKey: { set: true, hint: "6789", envVar: null, envSet: false, unreadable: false },
  });
  const request = await h.answer("modelProvider/create", { provider: created });
  await saving;
  assert.deepEqual(request.params, {
    name: "OpenAI 兼容服务",
    protocol: "openai-completions",
    baseUrl: "https://gw.example.com/v1",
    apiKey: "sk-secret-0123456789",
    headers: {},
    compat: null,
  });
  const state = h.store.getSnapshot();
  assert.equal(state.newForm, null, "the typed key is gone with the form");
  assert.deepEqual(state.page, { kind: "provider", providerId: created.id });
  assert.ok(state.dialog?.kind === "remote");
  const list = h.take("modelProvider/listRemoteModels");
  assert.equal("apiKey" in (list.params as object), false);
  assert.equal(JSON.stringify(h.store.getSnapshot()).includes("sk-secret"), false);
});

test("commands: an add interrupted by a lost connection is remembered until the next save or cancel", async () => {
  const h = setup();
  await h.load([]);
  h.commands.addProvider();
  h.commands.editForm("new", { ...newProviderForm(), baseUrl: "https://gw.example.com/v1" });
  const saving = h.commands.save("new");
  await h.reject("modelProvider/create", closed());
  await saving;
  const state = h.store.getSnapshot();
  assert.equal(state.newForm?.interrupted, true);
  assert.equal(state.newForm?.saving, false);
  assert.equal(state.newForm?.failure, null);
  assert.equal(state.newForm?.form.baseUrl, "https://gw.example.com/v1");
  void h.commands.save("new");
  assert.equal(h.store.getSnapshot().newForm?.interrupted, false);
  await h.reject("modelProvider/create", closed());
  h.commands.cancel("new");
  assert.equal(h.store.getSnapshot().newForm, null);
});

test("commands: saving changes sends the patch with the loaded revision and shows saved for a moment", async () => {
  const h = setup();
  const a = aProvider("A", [], { revision: "3" });
  await h.load([a]);
  h.commands.showProvider(a.id);
  h.commands.editForm(a.id, edited(a, { name: "A2" }));
  const saving = h.commands.save(a.id);
  const updated = { ...a, name: "A2", revision: "4" };
  const request = await h.answer("modelProvider/update", { provider: updated });
  await saving;
  assert.deepEqual(request.params, { providerId: a.id, revision: "3", patch: { name: "A2" } });
  const entry = h.store.getSnapshot().forms[a.id];
  assert.equal(entry?.justSaved, true);
  assert.equal(entry?.base?.revision, "4");
  assert.equal(hasUnsavedChanges(h.store.getSnapshot(), h.model.getProvider(a.id) ?? a), false);
  assert.equal(h.timers.at(-1)?.ms, SAVED_NOTICE_MS);
  h.timers.at(-1)?.run();
  assert.equal(h.store.getSnapshot().forms[a.id]?.justSaved, false);
});

test("commands: a conflict keeps the form; overwrite resends the same changes, discard loads the current content", async () => {
  const h = setup();
  const a = aProvider("A");
  await h.load([a]);
  h.commands.showProvider(a.id);
  h.commands.editForm(a.id, edited(a, { name: "mine" }));
  const saving = h.commands.save(a.id);
  const theirs = { ...a, baseUrl: "https://theirs.example.com/v1", revision: "2" };
  h.model.applyProviderUpdated(theirs);
  await h.reject("modelProvider/update", failure("model_provider.conflict", { revision: "2" }));
  await saving;
  const entry = h.store.getSnapshot().forms[a.id];
  assert.deepEqual(entry?.failure, { kind: "conflict" });
  assert.equal(entry?.form.name, "mine");
  assert.ok(entry?.base);
  assert.deepEqual(conflictFields(entry.base, h.model.getProvider(a.id) ?? a), [
    { field: "baseUrl", value: "https://theirs.example.com/v1" },
  ]);

  const overwriting = h.commands.overwrite(a.id);
  const request = await h.answer("modelProvider/update", { provider: { ...theirs, name: "mine", revision: "3" } });
  await overwriting;
  assert.deepEqual(request.params, { providerId: a.id, revision: "2", patch: { name: "mine" } });
  assert.equal(h.store.getSnapshot().forms[a.id]?.failure, null);
  assert.equal(h.store.getSnapshot().forms[a.id]?.form.baseUrl, "https://theirs.example.com/v1");

  h.commands.editForm(a.id, edited(a, { name: "again" }));
  h.commands.cancel(a.id);
  assert.equal(h.store.getSnapshot().forms[a.id], undefined, "discard shows the mirror's content");
});

test("commands: a form without changes follows the provider, one with changes does not", async () => {
  const h = setup();
  const a = aProvider("A");
  const b = aProvider("B");
  await h.load([a, b]);
  void h.commands.check(a.id);
  await h.answer("modelProvider/check", { type: "ok", via: "list", latencyMs: 5 });
  h.commands.editForm(b.id, edited(b, { name: "B mine" }));
  h.model.applyProviderUpdated({ ...a, name: "A theirs", revision: "2" });
  h.model.applyProviderUpdated({ ...b, name: "B theirs", revision: "2" });
  const state = h.store.getSnapshot();
  assert.equal(state.forms[a.id]?.form.name, "A theirs");
  assert.equal(state.forms[a.id]?.check.status, "ok");
  assert.equal(state.forms[b.id]?.form.name, "B mine");
  assert.equal(state.forms[b.id]?.base?.revision, "1");
});

test("commands: checking the connection always checks provider list", async () => {
  const h = setup();
  const a = aProvider("A", ["first", "second"], {
    apiKey: { set: true, hint: "abcd", envVar: null, envSet: false, unreadable: false },
  });
  await h.load([a]);
  h.commands.showProvider(a.id);

  const ok = h.commands.check(a.id);
  assert.equal(h.store.getSnapshot().forms[a.id]?.check.status, "running");
  const request = await h.answer("modelProvider/check", { type: "ok", via: "list", latencyMs: 321 });
  await ok;
  assert.equal((request.params as { providerId: string }).providerId, a.id);
  assert.deepEqual(h.store.getSnapshot().forms[a.id]?.check, { status: "ok", latencyMs: 321 });

  const failed = h.commands.check(a.id);
  await h.answer("modelProvider/check", {
    type: "failed",
    error: { code: "model.not_found", message: "m", rawMessage: "404: nope" },
  });
  await failed;
  assert.deepEqual(h.store.getSnapshot().forms[a.id]?.check, {
    status: "failed",
    notice: { message: "models.check.error.notFound", details: "404: nope" },
  });

  // Cancelled: nothing is shown.
  const cancelled = h.commands.check(a.id);
  h.commands.cancelCheck(a.id);
  await cancelled;
  assert.equal(h.store.getSnapshot().forms[a.id]?.check.status, "idle");
  assert.equal(h.pending.length, 0);

  // The connection was edited while the check ran: its result is dropped.
  const stale = h.commands.check(a.id);
  h.commands.editForm(a.id, edited(a, { baseUrl: "https://other.example.com/v1" }));
  await h.answer("modelProvider/check", { type: "ok", via: "list", latencyMs: 1 });
  await stale;
  assert.equal(h.store.getSnapshot().forms[a.id]?.check.status, "idle");

  // A lost connection shows nothing; a removed provider says so.
  const lost = h.commands.check(a.id);
  await h.reject("modelProvider/check", closed());
  await lost;
  assert.equal(h.store.getSnapshot().forms[a.id]?.check.status, "idle");
  const gone = h.commands.check(a.id);
  await h.reject("modelProvider/check", failure("model_provider.not_found"));
  await gone;
  assert.equal(h.store.getSnapshot().forms[a.id]?.check.status, "removed");

  // An invalid connection is not sent.
  h.commands.editForm(a.id, edited(a, { baseUrl: "nope" }));
  await h.commands.check(a.id);
  assert.equal(h.store.getSnapshot().forms[a.id]?.errors.baseUrl, "models.form.error.urlInvalid");
  assert.equal(h.pending.length, 0);
});

test("commands: testing one model", async () => {
  const h = setup();
  const a = aProvider("A", ["first", "second"], {
    apiKey: { set: true, hint: "abcd", envVar: null, envSet: false, unreadable: false },
  });
  await h.load([a]);
  const [first, second] = a.models;
  assert.ok(first && second);

  const ok = h.commands.checkModel(second.id);
  assert.deepEqual(h.store.getSnapshot().modelChecks[second.id], { status: "running" });
  const req = await h.answer("model/check", { type: "ok", via: "request", latencyMs: 412 });
  await ok;
  assert.deepEqual(req.params, { modelId: second.id });
  assert.deepEqual(h.store.getSnapshot().modelChecks[second.id], { status: "ok", latencyMs: 412 });

  // 404 mentions this model's upstream modelId.
  const notFound = h.commands.checkModel(first.id);
  await h.answer("model/check", {
    type: "failed",
    error: { code: "model.not_found", message: "m", rawMessage: "404: missing" },
  });
  await notFound;
  assert.deepEqual(h.store.getSnapshot().modelChecks[first.id], {
    status: "failed",
    notice: { message: "models.check.error.notFoundWithModel", params: { modelId: "first" }, details: "404: missing" },
  });

  // Renaming the provider keeps per-model check results; changing connection clears them.
  h.commands.editForm(a.id, edited(a, { name: "Renamed" }));
  const rename = h.commands.save(a.id);
  const renamed = { ...a, name: "Renamed", revision: "2" };
  await h.answer("modelProvider/update", { provider: renamed });
  await rename;
  assert.equal(h.store.getSnapshot().modelChecks[second.id]?.status, "ok");

  h.commands.editForm(a.id, edited(renamed, { baseUrl: "https://other.example.com/v1" }));
  const rewire = h.commands.save(a.id);
  await h.answer("modelProvider/update", {
    provider: { ...renamed, baseUrl: "https://other.example.com/v1", revision: "3" },
  });
  await rewire;
  assert.equal(h.store.getSnapshot().modelChecks[first.id], undefined);
  assert.equal(h.store.getSnapshot().modelChecks[second.id], undefined);

  // Cancelling clears running test; disconnect clears; model.not_found reports removed.
  const cancelling = h.commands.checkModel(first.id);
  h.commands.cancelModelCheck(first.id);
  await cancelling;
  assert.equal(h.store.getSnapshot().modelChecks[first.id], undefined);
  assert.equal(h.pending.length, 0);

  const lost = h.commands.checkModel(first.id);
  await h.reject("model/check", closed());
  await lost;
  assert.equal(h.store.getSnapshot().modelChecks[first.id], undefined);

  const gone = h.commands.checkModel(first.id);
  await h.reject("model/check", failure("model.not_found"));
  await gone;
  assert.deepEqual(h.store.getSnapshot().modelChecks[first.id], {
    status: "failed",
    notice: { message: "models.modelForm.removed", details: null },
  });

  // Removing a model elsewhere clears its check result.
  h.model.applyModelRemoved(a.id, first.id);
  assert.equal(h.store.getSnapshot().modelChecks[first.id], undefined);

  // Editing a model clears its check result.
  const okSecond = h.commands.checkModel(second.id);
  await h.answer("model/check", { type: "ok", via: "request", latencyMs: 55 });
  await okSecond;
  assert.equal(h.store.getSnapshot().modelChecks[second.id]?.status, "ok");
  h.commands.openEditModel(second.id);
  const dialog = h.store.getSnapshot().dialog;
  assert.ok(dialog?.kind === "model");
  h.commands.editModelForm({ ...dialog.form, modelId: "second-v2" });
  const savingModel = h.commands.submitModel();
  await h.answer("model/update", { model: { ...second, modelId: "second-v2", revision: "2" } });
  await savingModel;
  assert.equal(h.store.getSnapshot().modelChecks[second.id], undefined);
});

test("commands: fetching and adding models", async () => {
  const h = setup();
  const a = aProvider("A");
  await h.load([a]);
  h.commands.openRemote(a.id);
  await h.answer("modelProvider/listRemoteModels", {
    type: "ok",
    models: [remote("m1"), remote("m2"), remote("m3"), remote("old", { added: true })],
  });
  h.commands.changeRemote({ selected: ["m1", "m2", "m3", "old"] });
  const adding = h.commands.submitRemote();
  const dialog = () => {
    const current = h.store.getSnapshot().dialog;
    assert.ok(current?.kind === "remote");
    return current;
  };
  assert.deepEqual(dialog().adding, { index: 1, count: 3 });
  h.commands.changeRemote({ query: "ignored while adding" });
  assert.equal(dialog().query, "");
  assert.equal(h.pending.length, 1, "one request at a time");
  await h.answer("model/create", { model: aModel(a.id, "m1") });
  assert.deepEqual(dialog().adding, { index: 2, count: 3 });
  await h.reject("model/create", failure("boom"));
  await h.answer("model/create", { model: aModel(a.id, "m3") });
  await adding;
  const left = dialog();
  assert.equal(left.adding, null);
  assert.equal(left.leftover, 1);
  assert.deepEqual(left.added, ["m1", "m3"]);
  assert.deepEqual(Object.keys(left.failed), ["m2"]);
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "remoteItem", modelId: "m2" });

  // Again: only what is still ticked and not added.
  const again = h.commands.submitRemote();
  assert.deepEqual(dialog().adding, { index: 1, count: 1 });
  const request = await h.answer("model/create", { model: aModel(a.id, "m2") });
  await again;
  assert.equal((request.params as { modelId: string }).modelId, "m2");
  assert.equal(h.store.getSnapshot().dialog, null, "everything was added: the dialog closes");
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "fetch" });
  assert.equal(h.model.getProvider(a.id)?.models.length, 3);
});

test("commands: stopping a batch, and the failures of fetching", async () => {
  const h = setup();
  const a = aProvider("A", [], {
    apiKey: { set: false, hint: null, envVar: null, envSet: false, unreadable: false },
  });
  await h.load([a]);
  h.commands.openRemote(a.id);
  await h.answer("modelProvider/listRemoteModels", { type: "ok", models: [remote("m1"), remote("m2")] });
  h.commands.changeRemote({ selected: ["m1", "m2"] });
  const adding = h.commands.submitRemote();
  h.commands.stopRemote();
  await h.answer("model/create", { model: aModel(a.id, "m1") });
  await adding;
  assert.equal(h.pending.length, 0, "no request after stop");
  const stopped = h.store.getSnapshot().dialog;
  assert.ok(stopped?.kind === "remote");
  assert.equal(stopped.leftover, 1);
  assert.equal(stopped.stopping, false);
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "remoteSubmit" });

  // Closing cancels the request; a late answer finds no dialog.
  h.commands.closeDialog();
  h.commands.openRemote(a.id);
  h.commands.closeDialog();
  assert.equal(h.pending.length, 0);
  assert.equal(h.store.getSnapshot().dialog, null);

  h.commands.openRemote(a.id);
  await h.answer("modelProvider/listRemoteModels", {
    type: "failed",
    error: { code: "model.unauthorized", message: "m", rawMessage: "401" },
  });
  const failed = h.store.getSnapshot().dialog;
  assert.ok(failed?.kind === "remote" && failed.phase.status === "failed");
  assert.equal(failed.phase.notice.message, "models.check.error.keyRequired", "no key is saved");
  h.commands.retryRemote();
  const retried = h.store.getSnapshot().dialog;
  assert.ok(retried?.kind === "remote");
  assert.equal(retried.phase.status, "loading");
  await h.reject("modelProvider/listRemoteModels", failure("model_provider.not_found"));
  assert.equal(h.store.getSnapshot().dialog, null);
});

test("commands: adding and editing one model", async () => {
  const h = setup();
  const a = aProvider("A", ["m1"]);
  await h.load([a]);
  const dialog = () => {
    const current = h.store.getSnapshot().dialog;
    assert.ok(current?.kind === "model");
    return current;
  };
  h.commands.openAddModel(a.id);
  await h.commands.submitModel();
  assert.equal(dialog().errors.modelId, "models.modelForm.error.idRequired");
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "modelField", field: "modelId" });
  h.commands.editModelForm({ ...newModelForm(), modelId: "m1" });
  const duplicate = h.commands.submitModel();
  assert.equal(dialog().busy, true);
  await h.reject("model/create", failure("model.duplicate"));
  await duplicate;
  assert.equal(dialog().busy, false);
  assert.equal(dialog().errors.modelId, "models.modelForm.error.duplicate");
  h.commands.editModelForm({ ...newModelForm(), modelId: "m2" });
  const adding = h.commands.submitModel();
  const created = aModel(a.id, "m2");
  const request = await h.answer("model/create", { model: created });
  await adding;
  assert.deepEqual(request.params, { providerId: a.id, modelId: "m2" });
  assert.equal(h.store.getSnapshot().dialog, null);
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "modelRow", modelId: created.id });

  // Editing: conflict, then overwrite with the mirror's revision.
  h.commands.openEditModel(created.id);
  h.commands.editModelForm({ ...dialog().form, name: "Mine" });
  const saving = h.commands.submitModel();
  h.model.applyModelUpdated({ ...created, contextWindow: 64000, revision: "2" });
  await h.reject("model/update", failure("model.conflict", { revision: "2" }));
  await saving;
  assert.deepEqual(dialog().failure, { kind: "conflict" });
  const overwriting = h.commands.overwriteModel();
  const update = await h.answer("model/update", { model: { ...created, name: "Mine", revision: "3" } });
  await overwriting;
  assert.deepEqual(update.params, { modelId: created.id, revision: "2", patch: { name: "Mine" } });
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "modelEdit", modelId: created.id });

  // Discard loads what the mirror has; a model that is gone says so.
  h.commands.openEditModel(created.id);
  h.commands.editModelForm({ ...dialog().form, name: "Other" });
  h.model.applyModelUpdated({ ...created, name: "Theirs", revision: "4" });
  h.commands.discardModel();
  assert.equal(dialog().form.name, "Theirs");
  assert.equal(dialog().base?.revision, "4");
  h.commands.editModelForm({ ...dialog().form, name: "Late" });
  const late = h.commands.submitModel();
  await h.reject("model/update", failure("model.not_found"));
  await late;
  assert.deepEqual(dialog().failure, { kind: "removed" });
});

test("commands: removing a model moves the focus to its neighbour", async () => {
  const h = setup();
  const a = aProvider("A", ["m1", "m2", "m3"]);
  await h.load([a]);
  const [m1, m2, m3] = a.models;
  assert.ok(m1 && m2 && m3);
  const remove = async (id: ModelId, result: "ok" | RpcError): Promise<void> => {
    h.commands.askRemoveModel(id);
    const confirming = h.commands.confirmRemove();
    const busy = h.store.getSnapshot().dialog;
    assert.ok(busy?.kind === "removeModel" && busy.busy);
    if (result === "ok") await h.answer("model/delete", {});
    else await h.reject("model/delete", result);
    await confirming;
  };
  await remove(m2.id, "ok");
  assert.equal(h.store.getSnapshot().dialog, null);
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "modelRow", modelId: m3.id }, "the next row");
  await remove(m3.id, failure("boom"));
  const failed = h.store.getSnapshot().dialog;
  assert.ok(failed?.kind === "removeModel");
  assert.equal(failed.busy, false);
  assert.equal(failed.error?.message, "models.removeModel.failed");
  h.commands.closeDialog();
  await remove(m3.id, "ok");
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "modelRow", modelId: m1.id }, "else the one before");
  // Already gone on the Host: that is success.
  await remove(m1.id, failure("model.not_found"));
  assert.equal(h.store.getSnapshot().dialog, null);
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "fetch" });
});

test("commands: removing a provider from its page", async () => {
  const h = setup();
  const a = aProvider("A");
  const b = aProvider("B");
  await h.load([a, b]);
  h.commands.showProvider(a.id);
  h.commands.editForm(a.id, edited(a, { name: "unsaved" }));
  h.commands.askRemoveProvider(a.id);
  const confirming = h.commands.confirmRemove();
  // The notification arrives before the response: nothing changes yet.
  h.model.applyProviderRemoved(a.id);
  assert.deepEqual(h.store.getSnapshot().page, { kind: "provider", providerId: a.id });
  assert.equal(h.store.getSnapshot().forms[a.id]?.removed, false);
  await h.answer("modelProvider/delete", {});
  await confirming;
  const state = h.store.getSnapshot();
  assert.deepEqual(state.page, { kind: "list" });
  assert.equal(state.forms[a.id], undefined);
  assert.equal(state.dialog, null);
  assert.deepEqual(state.pendingFocus, { kind: "providerRow", providerId: b.id });

  h.commands.askRemoveProvider(b.id);
  const last = h.commands.confirmRemove();
  await h.reject("modelProvider/delete", failure("model_provider.not_found"));
  await last;
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "addProvider" });
});

test("commands: a provider removed elsewhere, by a notification or by a reread", async () => {
  const h = setup();
  const a = aProvider("A");
  const b = aProvider("B");
  await h.load([a, b]);
  h.commands.showProvider(a.id);
  h.commands.editForm(a.id, edited(a, { name: "unsaved" }));
  const checking = h.commands.check(a.id);
  h.model.applyProviderRemoved(a.id);
  await checking;
  assert.equal(h.store.getSnapshot().forms[a.id]?.removed, true);
  assert.equal(h.store.getSnapshot().forms[a.id]?.check.status, "idle");
  assert.equal(h.pending.length, 0, "its check is cancelled");
  h.commands.leavePage();
  assert.equal(h.store.getSnapshot().forms[a.id], undefined);

  h.commands.showProvider(b.id);
  h.commands.openAddModel(b.id);
  await h.load([]);
  assert.deepEqual(h.store.getSnapshot().page, { kind: "list" });
  assert.equal(h.store.getSnapshot().dialog, null);
});

test("commands: a model removed elsewhere while a dialog is about it", async () => {
  const h = setup();
  const a = aProvider("A", ["a1", "a2"]);
  await h.load([a]);
  const [a1, a2] = a.models;
  assert.ok(a1 && a2);
  h.commands.showProvider(a.id);

  h.commands.openEditModel(a1.id);
  h.model.applyModelRemoved(a.id, a1.id);
  const editing = h.store.getSnapshot().dialog;
  assert.ok(editing?.kind === "model");
  assert.deepEqual(editing.failure, { kind: "removed" }, "the dialog stays and says so");
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "modelClose" }, "only closing is left");
  h.commands.closeDialog();

  h.commands.askRemoveModel(a2.id);
  h.model.applyModelRemoved(a.id, a2.id);
  assert.equal(h.store.getSnapshot().dialog, null, "nothing is left to confirm");
  assert.deepEqual(h.store.getSnapshot().pendingFocus, { kind: "fetch" });
});

test("commands: where the focus goes when the page changes or a dialog is closed", async () => {
  const h = setup();
  const a = aProvider("A", ["a1"]);
  await h.load([a]);
  const [a1] = a.models;
  assert.ok(a1);
  const focus = () => h.store.getSnapshot().pendingFocus;

  h.commands.showProvider(a.id);
  assert.deepEqual(focus(), { kind: "back" });
  h.commands.showList();
  assert.deepEqual(focus(), { kind: "providerRow", providerId: a.id }, "back on the row the user came from");

  h.commands.addProvider();
  h.commands.cancel("new");
  assert.deepEqual(focus(), { kind: "addProvider" });
  h.commands.addProvider();
  h.commands.showList();
  assert.deepEqual(focus(), { kind: "addProvider" });

  // A provider is removed from its row's menu or from its own page: a cancelled dialog goes back to either.
  h.commands.askRemoveProvider(a.id);
  h.commands.closeDialog();
  assert.deepEqual(focus(), { kind: "providerRow", providerId: a.id });
  h.commands.showProvider(a.id);
  h.commands.askRemoveProvider(a.id);
  h.commands.closeDialog();
  assert.deepEqual(focus(), { kind: "removeProvider" });

  h.commands.openAddModel(a.id);
  h.commands.closeDialog();
  assert.deepEqual(focus(), { kind: "addModel" });
  h.commands.openEditModel(a1.id);
  h.commands.closeDialog();
  assert.deepEqual(focus(), { kind: "modelEdit", modelId: a1.id });
  h.commands.askRemoveModel(a1.id);
  h.commands.closeDialog();
  assert.deepEqual(focus(), { kind: "modelRemove", modelId: a1.id });

  h.commands.openRemote(a.id);
  h.commands.closeDialog();
  assert.deepEqual(focus(), { kind: "fetch" });
  assert.equal(h.pending.length, 0, "the list request is cancelled");

  h.commands.consumeFocus();
  h.commands.closeDialog();
  assert.equal(focus(), null, "closing nothing asks for nothing");
});

test("presets, per-provider proxy, and model reasoningOffParam validate and patch cleanly", async () => {
  const { matchPreset, PROVIDER_PRESETS } = await import("./presets.ts");
  const { validateProxyUrl } = await import("./form.ts");
  assert.equal(PROVIDER_PRESETS.length, 6);
  assert.equal(matchPreset("openai-responses", "https://api.openai.com/v1/"), "openai");
  assert.equal(matchPreset("anthropic-messages", "https://api.anthropic.com"), "anthropic");
  assert.equal(matchPreset("google-generative-ai", "https://generativelanguage.googleapis.com/v1beta"), "gemini");
  assert.equal(matchPreset("openai-completions", "https://api.deepseek.com/v1"), "deepseek");
  assert.equal(matchPreset("openai-completions", "http://localhost:11434/v1"), "ollama");
  assert.equal(matchPreset("openai-completions", "https://my-gateway.example/v1"), "custom");

  assert.equal(validateProxyUrl("http://127.0.0.1:7890"), undefined);
  assert.equal(validateProxyUrl("socks5://127.0.0.1:1080"), undefined);
  assert.equal(validateProxyUrl(""), "models.form.error.proxyRequired");
  assert.equal(validateProxyUrl("ftp://127.0.0.1:21"), "models.form.error.proxyInvalid");

  const base = aProvider("Test");
  const withProxy = { ...formFromProvider(base), proxyMode: "custom" as const, proxyUrl: "socks5://127.0.0.1:1080" };
  assert.equal(isDirty(withProxy, base), true);
  const valid = validateProviderForm(withProxy, NAMES, "save");
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.deepEqual(providerPatch(valid.values, withProxy.apiKey, base), {
      proxy: { mode: "custom", url: "socks5://127.0.0.1:1080" },
    });
  }

  const m = aModel(base.id, "gpt-5.4", { reasoningLevels: ["low", "high"] });
  const edit = validateEdit({ ...formFromModel(m), reasoningOffParam: "none" }, m);
  assert.equal(edit.ok, true);
  if (edit.ok) assert.deepEqual(edit.patch, { reasoningOffParam: "none" });

  // Custom retry attempts & base delay parsing.
  const { formatDelaySeconds, parseRetryBaseDelaySeconds, parseRetryMaxAttempts } = await import("./form.ts");
  assert.deepEqual(parseRetryMaxAttempts("0"), { ok: true, value: 0 });
  assert.deepEqual(parseRetryMaxAttempts("25"), { ok: true, value: 25 });
  assert.deepEqual(parseRetryMaxAttempts("100"), { ok: true, value: 100 });
  assert.equal(parseRetryMaxAttempts("-1").ok, false);
  assert.equal(parseRetryMaxAttempts("101").ok, false);
  assert.equal(parseRetryMaxAttempts("2.5").ok, false);
  assert.equal(parseRetryMaxAttempts("").ok, false);

  assert.deepEqual(parseRetryBaseDelaySeconds("0.1"), { ok: true, value: 100 });
  assert.deepEqual(parseRetryBaseDelaySeconds("1.5"), { ok: true, value: 1500 });
  assert.deepEqual(parseRetryBaseDelaySeconds("120"), { ok: true, value: 120000 });
  assert.equal(parseRetryBaseDelaySeconds("0.05").ok, false);
  assert.equal(parseRetryBaseDelaySeconds("301").ok, false);
  assert.equal(parseRetryBaseDelaySeconds("abc").ok, false);
  assert.equal(formatDelaySeconds(2000), "2");
  assert.equal(formatDelaySeconds(1500), "1.5");
  assert.equal(formatDelaySeconds(100), "0.1");
});

test("multi-protocol overrides, fullUrl, apiKeyEnv, remote auto-match, and config import/export", async () => {
  const { resolveEffectiveModelUrl } = await import("./form.ts");
  const { hasAdvancedModelConfig } = await import("./model-form.ts");
  const { effectiveRemoteProtocols, suggestNativeProtocol } = await import("./remote.ts");

  // Effective URL normalization preview mirrors Host rules.
  assert.deepEqual(
    resolveEffectiveModelUrl(
      { protocol: "openai-completions", baseUrl: "https://relay.example.com/v1", fullUrl: false },
      { protocol: "anthropic-messages", baseUrl: null, fullUrl: false },
    ),
    { protocol: "anthropic-messages", baseUrl: "https://relay.example.com", fullUrl: false },
  );
  assert.deepEqual(
    resolveEffectiveModelUrl(
      { protocol: "openai-completions", baseUrl: "https://relay.example.com/v1", fullUrl: false },
      { protocol: "google-generative-ai", baseUrl: null, fullUrl: false },
    ),
    { protocol: "google-generative-ai", baseUrl: "https://relay.example.com/v1beta", fullUrl: false },
  );

  // Full URL allows query strings and skips /v1 warnings, but rejects `#fragment`.
  const fullForm: ProviderForm = {
    ...newProviderForm(),
    name: "Azure",
    baseUrl: "https://azure.example.com/chat?api-version=2025",
    fullUrl: true,
    apiKeyEnv: "AZURE_KEY",
    authMode: "bearer",
    cacheRetention: "none",
  };
  const validFull = validateProviderForm(fullForm, NAMES, "save");
  assert.equal(validFull.ok, true);
  if (validFull.ok) {
    assert.deepEqual(providerInput(validFull.values), {
      name: "Azure",
      protocol: "openai-completions",
      baseUrl: "https://azure.example.com/chat?api-version=2025",
      fullUrl: true,
      apiKeyEnv: "AZURE_KEY",
      authMode: "bearer",
      cacheRetention: "none",
      headers: {},
      compat: null,
    });
  }
  assert.deepEqual(urlWarnings("openai-completions", "https://azure.example.com/chat?api-version=2025", true), []);
  assert.deepEqual(
    urlWarnings("google-generative-ai", "https://generativelanguage.googleapis.com", false).map((w) => w.message),
    ["models.form.warnGeminiNoPath"],
  );
  const badEnv = validateProviderForm({ ...fullForm, apiKeyEnv: "123-BAD" }, NAMES, "save");
  assert.equal(badEnv.ok, false);
  if (!badEnv.ok) assert.equal(badEnv.errors.apiKeyEnv, "models.form.error.apiKeyEnv");

  // Edit model form patches protocol, baseUrl, fullUrl, supportsImage, authMode, cacheRetention, compat.
  const baseModel = aModel(newId("mpr", 90), "claude-sonnet-4-5");
  const modelForm = formFromModel(baseModel);
  assert.equal(hasAdvancedModelConfig(modelForm), false);
  const editedModel = validateEdit(
    {
      ...modelForm,
      protocol: "anthropic-messages",
      baseUrl: "https://gw.example.com/ant?v=1",
      fullUrl: true,
      supportsImage: true,
      authMode: "bearer",
      cacheRetention: "long",
      compat: '{"forceAdaptiveThinking":true}',
    },
    baseModel,
  );
  assert.equal(editedModel.ok, true);
  if (editedModel.ok) {
    assert.deepEqual(editedModel.patch, {
      protocol: "anthropic-messages",
      baseUrl: "https://gw.example.com/ant?v=1",
      fullUrl: true,
      input: ["text", "image"],
      authMode: "bearer",
      cacheRetention: "long",
      compat: { forceAdaptiveThinking: true },
    });
  }
  assert.equal(hasAdvancedModelConfig({ ...modelForm, authMode: "bearer" }), true);
  assert.equal(
    shouldWarnCrossProtocolCache("openai-completions", "https://relay.example.com/v1", "claude-sonnet-4-6"),
    true,
  );
  assert.equal(
    shouldWarnCrossProtocolCache("openai-responses", "https://relay.example.com/v1", "claude-opus-4-6"),
    true,
  );
  assert.equal(
    shouldWarnCrossProtocolCache("anthropic-messages", "https://relay.example.com", "claude-sonnet-4-6"),
    false,
  );
  assert.equal(
    shouldWarnCrossProtocolCache("openai-completions", "https://openrouter.ai/api/v1", "anthropic/claude-sonnet-4-6"),
    false,
  );
  assert.equal(shouldWarnCrossProtocolCache("openai-completions", "https://relay.example.com/v1", "gpt-5.4"), false);

  // Remote opt-in native protocol matching.
  assert.equal(suggestNativeProtocol("anthropic/claude-sonnet-4-5"), "anthropic-messages");
  assert.equal(suggestNativeProtocol("gpt-5.4"), "openai-responses");
  assert.equal(suggestNativeProtocol("o3-mini"), "openai-responses");
  assert.equal(suggestNativeProtocol("google/gemini-2.5-pro"), "google-generative-ai");
  assert.equal(suggestNativeProtocol("deepseek-chat"), null);
  assert.equal(effectiveRemoteProtocols({ modelId: "claude-sonnet-4-5" }, "openai-completions", false).protocol, null);
  assert.equal(
    effectiveRemoteProtocols({ modelId: "claude-sonnet-4-5" }, "openai-completions", true).protocol,
    "anthropic-messages",
  );
  assert.equal(effectiveRemoteProtocols({ modelId: "claude-sonnet-4-5" }, "anthropic-messages", true).protocol, null);

  // Commands: remote submit respects autoMatchProtocol, and config import/export updates transferNotice.
  const h = setup();
  const relay = aProvider("Relay");
  await h.load([relay]);
  h.commands.openRemote(relay.id);
  await h.answer("modelProvider/listRemoteModels", {
    type: "ok",
    models: [remote("claude-sonnet-4-5"), remote("deepseek-chat")],
  });
  h.commands.changeRemote({ selected: ["claude-sonnet-4-5", "deepseek-chat"], autoMatchProtocol: true });
  const submitting = h.commands.submitRemote();
  const firstReq = await h.answer("model/create", {
    model: aModel(relay.id, "claude-sonnet-4-5", { protocol: "anthropic-messages" }),
  });
  assert.equal((firstReq.params as { protocol?: string }).protocol, "anthropic-messages");
  const secondReq = await h.answer("model/create", { model: aModel(relay.id, "deepseek-chat") });
  assert.equal("protocol" in (secondReq.params as Record<string, unknown>), false);
  await submitting;

  // Export & import config via commands.
  const exporting = h.commands.exportConfig();
  await h.answer("modelProvider/exportConfig", { config: { version: 1, providers: [] } });
  assert.deepEqual(await exporting, { version: 1, providers: [] });

  await h.commands.importConfigText("not json");
  assert.equal(h.store.getSnapshot().transferNotice?.kind, "error");
  assert.equal(h.store.getSnapshot().transferNotice?.notice.message, "models.list.importInvalid");

  const importing = h.commands.importConfigText(JSON.stringify({ version: 1, providers: [] }));
  await h.answer("modelProvider/importConfig", {
    importedProviders: 1,
    importedModels: 2,
    skippedModels: 0,
    needsApiKeyCount: 1,
  });
  await importing;
  assert.equal(h.store.getSnapshot().transferNotice?.kind, "ok");
  assert.equal(h.store.getSnapshot().transferNotice?.notice.message, "models.list.importOkNeedsKey");
});

test("multi-protocol form editing, gateway metadata for custom model names, revealApiKey, and protocol_unsupported selection", async () => {
  const { effectiveRemoteProtocols } = await import("./remote.ts");

  // Authoritative gateway metadata takes priority even for arbitrary custom model names and autoMatchProtocol=false.
  assert.deepEqual(
    effectiveRemoteProtocols(
      {
        modelId: "my-corp-alias",
        protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
      },
      "openai-completions",
      false,
    ),
    {
      protocol: "openai-completions",
      protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
      badges: ["openai-completions", "anthropic-messages", "google-generative-ai"],
    },
  );
  assert.deepEqual(
    effectiveRemoteProtocols(
      { modelId: "my-claude-alias", protocols: ["anthropic-messages"] },
      "openai-completions",
      false,
    ),
    {
      protocol: "anthropic-messages",
      protocols: ["anthropic-messages"],
      badges: ["anthropic-messages"],
    },
  );

  // Model form patches multi-protocol arrays & preferred default cleanly.
  const providerId = newId("mpr", 95);
  const m = aModel(providerId, "my-corp-alias");
  const editedMulti = validateEdit(
    {
      ...formFromModel(m),
      protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
      protocol: "anthropic-messages",
    },
    m,
  );
  assert.equal(editedMulti.ok, true);
  if (editedMulti.ok) {
    assert.deepEqual(editedMulti.patch, {
      protocol: "anthropic-messages",
      protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
    });
  }

  // Commands submitRemote writes full protocols array from gateway metadata without name auto-matching.
  const h = setup();
  const relay = aProvider("Relay");
  await h.load([relay]);
  h.commands.openRemote(relay.id);
  await h.answer("modelProvider/listRemoteModels", {
    type: "ok",
    models: [
      {
        modelId: "my-corp-alias",
        name: "My Corp Alias",
        contextWindow: 128000,
        maxOutputTokens: 8192,
        reasoningLevels: [],
        input: ["text"],
        protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
        ownedBy: "anthropic",
        added: false,
      },
    ],
  });
  h.commands.changeRemote({ selected: ["my-corp-alias"], autoMatchProtocol: false });
  const submitting = h.commands.submitRemote();
  const req = await h.answer("model/create", {
    model: aModel(relay.id, "my-corp-alias", {
      protocol: "openai-completions",
      protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
    }),
  });
  assert.deepEqual((req.params as { protocols?: string[] }).protocols, [
    "openai-completions",
    "anthropic-messages",
    "google-generative-ai",
  ]);
  await submitting;

  // On-demand revealApiKey passes providerId through RPC.
  const revealing = h.model.revealApiKey(relay.id);
  await h.answer("modelProvider/revealApiKey", { apiKey: "sk-revealed-secret" });
  assert.equal(await revealing, "sk-revealed-secret");

  // Selection resolves multi-protocol default and flags protocol_unsupported when unchecked later.
  const multiModel = aModel(relay.id, "dual", {
    protocol: "anthropic-messages",
    protocols: ["openai-completions", "anthropic-messages"],
  });
  await h.load([{ ...relay, models: [multiModel] }]);
  const sessionId = newId("ses");
  h.env.sessions.set(sessionId, { modelId: multiModel.id, protocol: "google-generative-ai", reasoning: "off" });
  assert.deepEqual(h.model.selectionFor({ kind: "session", sessionId }), {
    state: "protocol_unsupported",
    model: h.model.getModel(multiModel.id),
    protocol: "google-generative-ai",
    supportedProtocols: ["openai-completions", "anthropic-messages"],
    reasoning: "off",
  });

  // Legacy single-override model (protocol !== null, protocols === null) is not dirty when untouched,
  // and reordering protocols without changing the set produces an empty patch.
  const legacySingle = aModel(relay.id, "legacy-claude", { protocol: "anthropic-messages", protocols: null });
  const legacyForm = formFromModel(legacySingle);
  assert.equal(modelFormDirty(legacyForm, legacySingle), false);
  assert.deepEqual(validateEdit(legacyForm, legacySingle), { ok: true, patch: {} });

  const multiForm = formFromModel(multiModel);
  assert.equal(
    modelFormDirty({ ...multiForm, protocols: ["anthropic-messages", "openai-completions"] }, multiModel),
    false,
  );
  assert.deepEqual(
    validateEdit({ ...multiForm, protocols: ["anthropic-messages", "openai-completions"] }, multiModel),
    { ok: true, patch: {} },
  );

  // When gateway advertises 2+ protocols and autoMatchProtocol is enabled, the matched native protocol becomes preferred default.
  assert.deepEqual(
    effectiveRemoteProtocols(
      {
        modelId: "claude-sonnet-4-5",
        protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
      },
      "openai-completions",
      true,
    ),
    {
      protocol: "anthropic-messages",
      protocols: ["anthropic-messages", "openai-completions", "google-generative-ai"],
      badges: ["anthropic-messages", "openai-completions", "google-generative-ai"],
    },
  );
});

test("isNewProviderFormDirty treats protocol switches away from default as dirty", () => {
  const initial = newProviderForm();
  assert.equal(isNewProviderFormDirty(initial), false);
  assert.equal(isNewProviderFormDirty({ ...initial, protocol: "anthropic-messages" }), true);
  assert.equal(isNewProviderFormDirty({ ...initial, apiKey: { mode: "replace", value: "sk-test" } }), true);
});

test("picker and command palette preserve off, supported protocol overrides and do nothing for the current model", async () => {
  const h = setup();
  const provider = aProvider("Dual");
  const config: Partial<Model> = { protocols: ["openai-completions", "openai-responses"], reasoningLevels: ["high"] };
  const first = aModel(provider.id, "first", config);
  const second = aModel(provider.id, "second", config);
  const other = aModel(provider.id, "other", { protocol: "anthropic-messages" });
  await h.load([{ ...provider, models: [first, second, other] }]);
  const sessionId = newId("ses");
  const target = { kind: "session", sessionId } as const;
  h.env.sessions.set(sessionId, { modelId: first.id, protocol: "openai-responses", reasoning: "off" });
  await h.model.pick(target, { kind: "model", modelId: first.id });
  await h.model.pick(target, { kind: "reasoning", modelId: first.id, reasoning: "off" });
  assert.deepEqual(
    h.sent.map((c) => c.method),
    ["modelProvider/list"],
  );
  const next = h.model.pick(target, { kind: "model", modelId: second.id });
  const request = await h.answer("session/setModel", { session: {} });
  assert.deepEqual(request.params, { sessionId, modelId: second.id, reasoning: "off", protocol: "openai-responses" });
  await h.answer("model/setDefault", {});
  await next;
  const high = h.model.pick(target, { kind: "reasoning", modelId: first.id, reasoning: "high" });
  const reasoning = await h.answer("session/setModel", { session: {} });
  assert.deepEqual(reasoning.params, { sessionId, modelId: first.id, reasoning: "high", protocol: "openai-responses" });
  await h.answer("model/setDefault", {});
  await high;
  h.env.sessions.set(sessionId, { modelId: other.id, protocol: null, reasoning: "off" });
  await assert.rejects(h.model.pick(target, { kind: "reasoning", modelId: first.id, reasoning: "high" }), {
    code: "model.conflict",
  });
});
