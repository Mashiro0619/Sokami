import assert from "node:assert/strict";
import test from "node:test";
import type { ModelProvider } from "@sokami/host-models/protocol";
import { flattenModels, switchModel } from "./session-model.ts";

test("session model choices distinguish inheritance, explicit protocols and unsupported overrides", () => {
  const provider = {
    name: "Lab",
    protocol: "openai-responses",
    models: [
      { id: "one", protocol: null, protocols: null, reasoningLevels: [] },
      {
        id: "dual",
        protocol: "openai-completions",
        protocols: ["openai-responses", "openai-completions"],
        reasoningLevels: ["high"],
      },
      {
        id: "first",
        protocol: null,
        protocols: ["anthropic-messages", "openai-responses"],
        reasoningLevels: ["medium"],
      },
    ],
  } as ModelProvider;
  const [single, dual, first] = flattenModels([provider]);
  assert.ok(single && dual && first);
  assert.deepEqual(single.protocols, ["openai-responses"]);
  assert.equal(dual.defaultProtocol, "openai-completions");
  assert.equal(first.defaultProtocol, "anthropic-messages");
  assert.deepEqual(switchModel(dual, "openai-responses", "high"), {
    modelId: "dual",
    protocol: "openai-responses",
    reasoning: "high",
  });
  assert.deepEqual(switchModel(single, "anthropic-messages", "high"), {
    modelId: "one",
    protocol: null,
    reasoning: "off",
  });
  assert.deepEqual(switchModel(first, null, "off"), { modelId: "first", protocol: null, reasoning: "off" });
});
