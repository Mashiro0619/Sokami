// Contract & i18n parity tests for `@sokami/desktop-skills`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

describe("@sokami/desktop-skills", () => {
  it("silences disconnect preview errors and maintains strict zh-CN / en-US key parity", () => {
    const pageSrc = readFileSync(new URL("./components/skills-settings-page.tsx", import.meta.url), "utf8");
    assert.ok(pageSrc.includes("if (!connected)"), "must silence disconnect errors on skill preview");
    assert.deepEqual(Object.keys(zhCN).sort(), Object.keys(enUS).sort());
  });
});
