// Contract & i18n parity tests for `@sokami/desktop-hooks`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

describe("@sokami/desktop-hooks", () => {
  it("silences disconnect toasts in test-run handler and maintains zh-CN / en-US key parity", () => {
    const pageSrc = readFileSync(new URL("./components/hooks-settings-page.tsx", import.meta.url), "utf8");
    assert.ok(pageSrc.includes("if (!connected) return;"), "must silence disconnect errors in handleTest");
    assert.deepEqual(Object.keys(zhCN).sort(), Object.keys(enUS).sort());
  });
});
