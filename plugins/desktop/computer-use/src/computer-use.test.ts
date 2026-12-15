// Contract, progressive-disclosure, a11y, and i18n parity tests for `@sokami/desktop-computer-use`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

describe("@sokami/desktop-computer-use", () => {
  it("enforces Day-0 progressive disclosure, focusableWhenDisabled, and labeled custom binary input", () => {
    const toggleSrc = readFileSync(new URL("./components/composer-toggle.tsx", import.meta.url), "utf8");
    assert.ok(toggleSrc.includes("if (sessionId === null) return null;"), "must hide on Day-0 new sessions");
    assert.ok(toggleSrc.includes('binarySource === "missing"'), "must hide when agent-desktop is not installed");
    assert.ok(toggleSrc.includes("focusableWhenDisabled"), "disabled toggle must remain keyboard-focusable");

    const settingsSrc = readFileSync(new URL("./components/settings-page.tsx", import.meta.url), "utf8");
    assert.ok(
      settingsSrc.includes('aria-label={t("computer-use.settings.customPathTitle")}'),
      "custom binary input must carry an accessible aria-label",
    );
  });

  it("maintains strict zh-CN / en-US key parity", () => {
    assert.deepEqual(Object.keys(zhCN).sort(), Object.keys(enUS).sort());
  });
});
