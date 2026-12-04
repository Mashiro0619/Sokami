// Tests for what the entries of the input area show as plain data: the onboarding notice, the picker's list and
// trigger, the reasoning levels, and the words of a failed switch.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type ModelProviderId, newId } from "@sokami/contracts";
import type { Model, ModelProvider } from "@sokami/host-models/protocol";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
import {
  levelFor,
  levelOptions,
  onboarding,
  pickerGroups,
  protocolFor,
  showsProtocol,
  showsReasoning,
  switchFailure,
  triggerNames,
} from "./picker.ts";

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

function aProvider(name: string, models: (id: ModelProviderId) => Model[] = () => []): ModelProvider {
  clock += 1;
  const id = newId("mpr", clock);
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
    createdAt: clock,
    updatedAt: clock,
    models: models(id),
  };
}

function failure(code: string): RpcError {
  return new RpcError(RPC_CODE.application, `failed with ${code}`, { code });
}

const names = (groups: readonly { provider: ModelProvider; models: readonly Model[] }[]): [string, string[]][] =>
  groups.map((group) => [group.provider.name, group.models.map((model) => model.name)]);

test("onboarding: the first case that holds", () => {
  const ready = { status: "ready", error: null } as const;
  const empty = aProvider("Empty");
  const other = aProvider("Other");
  const full = aProvider("Full", (id) => [aModel(id, "m")]);

  assert.equal(onboarding({ status: "loading", error: null }, []), null);
  const error = failure("storage.failed");
  assert.deepEqual(onboarding({ status: "error", error }, [full]), {
    kind: "loadFailed",
    details: "storage.failed: failed with storage.failed",
  });
  assert.deepEqual(onboarding({ status: "error", error: null }, []), { kind: "loadFailed", details: null });
  assert.deepEqual(onboarding(ready, []), { kind: "noProvider" });
  // One provider without models: the button goes straight to it.
  assert.deepEqual(onboarding(ready, [empty]), { kind: "noModel", providerId: empty.id });
  assert.deepEqual(onboarding(ready, [empty, other]), { kind: "noModel", providerId: null });
  assert.equal(onboarding(ready, [empty, full]), null);
});

test("picker list: providers in order, none without a model; every word in the name, the id or the provider", () => {
  const alpha = aProvider("Alpha Cloud", (id) => [
    aModel(id, "gpt-5-mini", { name: "GPT-5 mini" }),
    aModel(id, "o-large", { name: "Large" }),
  ]);
  const empty = aProvider("Empty");
  const beta = aProvider("Beta", (id) => [aModel(id, "claude-next", { name: "Claude Next" })]);
  const providers = [alpha, empty, beta];

  assert.deepEqual(names(pickerGroups(providers, "")), [
    ["Alpha Cloud", ["GPT-5 mini", "Large"]],
    ["Beta", ["Claude Next"]],
  ]);
  // The display name, whatever the case.
  assert.deepEqual(names(pickerGroups(providers, "CLAUDE")), [["Beta", ["Claude Next"]]]);
  // The upstream id.
  assert.deepEqual(names(pickerGroups(providers, "o-large")), [["Alpha Cloud", ["Large"]]]);
  // The provider's name brings all its models.
  assert.deepEqual(names(pickerGroups(providers, "cloud")), [["Alpha Cloud", ["GPT-5 mini", "Large"]]]);
  // Each word on its own, in any of the three texts.
  assert.deepEqual(names(pickerGroups(providers, "  alpha   mini ")), [["Alpha Cloud", ["GPT-5 mini"]]]);
  assert.deepEqual(names(pickerGroups(providers, "alpha claude")), []);
  // The objects of the mirror are handed on.
  assert.equal(pickerGroups(providers, "large")[0]?.models[0], alpha.models[1]);
});

test("trigger: the provider's name is added when another provider has a model of the same name", () => {
  const a = aProvider("A", (id) => [aModel(id, "x", { name: "Same" }), aModel(id, "y", { name: "Same" })]);
  const b = aProvider("B", (id) => [aModel(id, "z", { name: "Same" }), aModel(id, "w", { name: "Only" })]);
  const [x] = a.models;
  const [z, w] = b.models;
  assert.ok(x !== undefined && z !== undefined && w !== undefined);
  assert.deepEqual(triggerNames(x, [a, b]), { model: "Same", provider: "A", ambiguous: true });
  assert.deepEqual(triggerNames(w, [a, b]), { model: "Only", provider: "B", ambiguous: false });
  // The same name twice within one provider does not count.
  assert.deepEqual(triggerNames(x, [a]), { model: "Same", provider: "A", ambiguous: false });
  // The provider left the mirror a moment before the model's selection followed.
  assert.deepEqual(triggerNames(z, [a]), { model: "Same", provider: "", ambiguous: true });
});

test("reasoning: the level a switch keeps, the menu's items, and when the control shows", () => {
  const id: ModelProviderId = newId("mpr");
  const plain = aModel(id, "plain");
  const thinker = aModel(id, "thinker", { reasoningLevels: ["high", "low"] });

  assert.equal(levelFor(thinker, "high"), "high");
  assert.equal(levelFor(thinker, "medium"), "off");
  assert.equal(levelFor(plain, "high"), "off");
  assert.equal(levelFor(plain, "off"), "off");

  assert.deepEqual(levelOptions(thinker), ["off", "low", "high"]);
  assert.deepEqual(levelOptions(plain), ["off"]);

  assert.equal(showsReasoning({ state: "none" }), false);
  assert.equal(showsReasoning({ state: "model_missing", protocol: null, reasoning: "high" }), false);
  assert.equal(
    showsReasoning({
      state: "ok",
      model: plain,
      protocol: "openai-completions",
      supportedProtocols: ["openai-completions"],
      reasoning: "off",
    }),
    false,
  );
  assert.equal(
    showsReasoning({
      state: "ok",
      model: thinker,
      protocol: "openai-completions",
      supportedProtocols: ["openai-completions"],
      reasoning: "off",
    }),
    true,
  );
  // A level the model lost: shown, with nothing to choose but "off".
  assert.equal(
    showsReasoning({
      state: "reasoning_unsupported",
      model: plain,
      protocol: "openai-completions",
      supportedProtocols: ["openai-completions"],
      reasoning: "high",
    }),
    true,
  );
});

test("protocol control: shows only for multi-protocol models or protocol_unsupported, and keeps supported protocol on switch", () => {
  const id: ModelProviderId = newId("mpr");
  const single = aModel(id, "single");
  const multi = aModel(id, "multi", {
    protocol: "anthropic-messages",
    protocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
  });

  assert.equal(protocolFor(single, "openai-completions", "anthropic-messages"), null);
  assert.equal(protocolFor(multi, "openai-completions", "google-generative-ai"), "google-generative-ai");
  assert.equal(protocolFor(multi, "openai-completions", "openai-responses"), "anthropic-messages");
  assert.equal(protocolFor(multi, "openai-completions", null), "anthropic-messages");

  assert.equal(showsProtocol({ state: "none" }), false);
  assert.equal(showsProtocol({ state: "model_missing", protocol: "anthropic-messages", reasoning: "off" }), false);
  assert.equal(
    showsProtocol({
      state: "ok",
      model: single,
      protocol: "openai-completions",
      supportedProtocols: ["openai-completions"],
      reasoning: "off",
    }),
    false,
  );
  assert.equal(
    showsProtocol({
      state: "ok",
      model: multi,
      protocol: "anthropic-messages",
      supportedProtocols: ["openai-completions", "anthropic-messages", "google-generative-ai"],
      reasoning: "off",
    }),
    true,
  );
  assert.equal(
    showsProtocol({
      state: "protocol_unsupported",
      model: single,
      protocol: "anthropic-messages",
      supportedProtocols: ["openai-completions"],
      reasoning: "off",
    }),
    true,
  );
  assert.equal(switchFailure(new Error("boom"), "protocol").kind, "error");
});

test("a failed switch: the two codes with a sentence of their own, a lost connection, and the rest with details", () => {
  assert.deepEqual(switchFailure(failure(CONNECTION_CLOSED), "model"), { kind: "disconnected" });
  assert.deepEqual(switchFailure(failure("session.not_found"), "model"), {
    kind: "error",
    notice: { message: "models.switch.sessionGone", details: null },
  });
  assert.deepEqual(switchFailure(failure("model.not_found"), "reasoning"), {
    kind: "error",
    notice: { message: "models.switch.modelGone", details: null },
  });
  assert.deepEqual(switchFailure(failure("settings.write_failed"), "model"), {
    kind: "error",
    notice: {
      message: "models.switch.modelFailed",
      details: "settings.write_failed: failed with settings.write_failed",
    },
  });
  assert.deepEqual(switchFailure(new Error("boom"), "reasoning"), {
    kind: "error",
    notice: { message: "models.switch.reasoningFailed", details: "boom" },
  });
});
