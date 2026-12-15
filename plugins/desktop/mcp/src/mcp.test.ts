// Behavioral tests for `@sokami/desktop-mcp` curated presets & bilingual locale parity.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { MCP_SERVER_PRESETS } from "./presets.ts";

describe("@sokami/desktop-mcp", () => {
  it("curated MCP presets use deferred loading, unique ids/names, and privacy/isolation flags", () => {
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const preset of MCP_SERVER_PRESETS) {
      assert.equal(ids.has(preset.id), false, `duplicate preset id: ${preset.id}`);
      assert.equal(names.has(preset.config.name), false, `duplicate preset server name: ${preset.config.name}`);
      ids.add(preset.id);
      names.add(preset.config.name);
      assert.equal(preset.config.transport, "stdio");
      assert.equal(preset.config.toolLoading, "deferred");
      assert.ok(preset.labelKey in zhCN, `missing zh-CN key: ${preset.labelKey}`);
      assert.ok(preset.labelKey in enUS, `missing en-US key: ${preset.labelKey}`);
    }
    const devtools = MCP_SERVER_PRESETS.find((p) => p.id === "chrome-devtools");
    assert.ok(devtools?.config.args?.includes("--redact-network-headers"));
    assert.ok(devtools?.config.args?.includes("--isolated"));
  });

  it("maintains strict zh-CN / en-US key parity", () => {
    assert.deepEqual(Object.keys(zhCN).sort(), Object.keys(enUS).sort());
  });
});
