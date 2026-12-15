// Behavioral tests for `@sokami/desktop-notifications` sound synthesizer fallback & locale parity.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { disposeAudioContext, playNotificationChime } from "./sound.ts";

describe("@sokami/desktop-notifications", () => {
  it("fails gracefully without Web Audio / window and disposes cleanly", async () => {
    assert.equal(await playNotificationChime("approval"), false);
    assert.equal(await playNotificationChime("completed"), false);
    assert.equal(await playNotificationChime("failed"), false);
    disposeAudioContext();
  });

  it("maintains strict zh-CN / en-US key parity", () => {
    assert.deepEqual(Object.keys(zhCN).sort(), Object.keys(enUS).sort());
  });
});
