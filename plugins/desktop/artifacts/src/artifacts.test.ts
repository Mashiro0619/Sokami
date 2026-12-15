// Contract & i18n parity tests for `@sokami/desktop-artifacts`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

function placeholders(msg: unknown): string[] {
  const text = typeof msg === "string" ? msg : JSON.stringify(msg);
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1] ?? ""))].sort();
}

describe("@sokami/desktop-artifacts", () => {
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

  it("renders artifacts strictly inside ArtifactFrame without allow-same-origin", () => {
    const src = readFileSync(new URL("./components/artifact-panel-tab.tsx", import.meta.url), "utf8");
    assert.equal(src.includes("allow-same-origin"), false, "artifact panel must never grant allow-same-origin");
    assert.ok(src.includes("ArtifactFrame"), "artifact panel must render via sandboxed ArtifactFrame");
  });
});
