// Behavioral tests for `@sokami/desktop-context` view store & bilingual locale parity.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newId } from "@sokami/contracts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createContextViewStore } from "./store.ts";

describe("@sokami/desktop-context", () => {
  it("isolates inspector snapshots across session switches, tracks compacting set, and drops removed sessions", () => {
    const store = createContextViewStore();
    const s1 = newId("ses", 1);
    const s2 = newId("ses", 2);

    store.actions.openInspector(s1);
    assert.equal(store.getSnapshot().inspectorOpen, true);
    assert.equal(store.getSnapshot().loadingInspection, true);

    const inspection1 = {
      sessionId: s1,
      usage: { estimatedTokens: 1200, contextWindow: 8000, ratio: 0.15, source: "estimated" as const },
    } as never;
    store.actions.setInspection(s1, inspection1);
    assert.equal(store.getSnapshot().loadingInspection, false);
    assert.equal(store.getSnapshot().inspection, inspection1);
    assert.deepEqual(store.getSnapshot().usageBySession[s1], (inspection1 as { usage: unknown }).usage);

    // Switching to s2 clears stale s1 inspection immediately; late s1 inspection cannot overwrite s2.
    store.actions.openInspector(s2);
    assert.equal(store.getSnapshot().inspection, null);
    assert.equal(store.getSnapshot().loadingInspection, true);
    store.actions.setInspection(s1, inspection1);
    assert.equal(store.getSnapshot().inspection, null);
    assert.equal(store.getSnapshot().loadingInspection, true);

    // Compacting tracking is idempotent and cleaned up on dropSession.
    store.actions.setCompacting(s2, true);
    store.actions.setCompacting(s2, true);
    assert.deepEqual(store.getSnapshot().compactingSessionIds, [s2]);

    store.actions.dropSession(s2);
    assert.equal(store.getSnapshot().inspectorOpen, false);
    assert.equal(store.getSnapshot().inspectorSessionId, null);
    assert.deepEqual(store.getSnapshot().compactingSessionIds, []);
  });

  it("maintains strict zh-CN / en-US key parity", () => {
    assert.deepEqual(Object.keys(zhCN).sort(), Object.keys(enUS).sort());
  });
});
