// Contract & i18n parity tests for `@sokami/desktop-memory`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

function placeholders(msg: unknown): string[] {
  const text = typeof msg === "string" ? msg : JSON.stringify(msg);
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1] ?? ""))].sort();
}

describe("@sokami/desktop-memory", () => {
  it("maintains strict zh-CN / en-US key and placeholder parity", () => {
    const zhKeys = Object.keys(zhCN).sort();
    const enKeys = Object.keys(enUS).sort();
    assert.deepEqual(zhKeys, enKeys);
    for (const key of zhKeys) {
      assert.deepEqual(
        placeholders(zhCN[key as keyof typeof zhCN]),
        placeholders(enUS[key as keyof typeof enUS]),
        `placeholder mismatch for ${key}`,
      );
    }
  });
});
