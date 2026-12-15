// Behavioral tests for `@sokami/desktop-swarm` view store cache protection, pruning, and locale parity.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newId } from "@sokami/contracts";
import type { SwarmSnapshot } from "@sokami/host-swarm/protocol";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createSwarmViewStore } from "./store.ts";

function makeSnapshot(rootSessionId: ReturnType<typeof newId<"ses">>, tag: string): SwarmSnapshot {
  return {
    team: { id: newId("swm", 1), rootSessionId, title: tag },
    members: [],
    messages: [],
    tasks: [],
  } as unknown as SwarmSnapshot;
}

describe("@sokami/desktop-swarm", () => {
  it("prevents stale Split View prefetch from clobbering active snapshot and prunes excess cached roots", () => {
    const store = createSwarmViewStore();
    const r1 = newId("ses", 1);
    const fresh = makeSnapshot(r1, "fresh");
    const stale = makeSnapshot(r1, "stale");

    store.setRootSession(r1);
    store.setSnapshot(r1, fresh);
    assert.equal(store.get().snapshot, fresh);

    // Background prefetch for active loaded root must not clobber fresh snapshot.
    store.cacheSnapshot(r1, stale);
    assert.equal(store.get().snapshot, fresh);

    // Populate > 8 roots and verify pruneCache retains active root + keepRoots only.
    const keep = newId("ses", 2);
    store.cacheSnapshot(keep, makeSnapshot(keep, "keep"));
    for (let i = 3; i <= 11; i += 1) {
      const rid = newId("ses", i);
      store.cacheSnapshot(rid, makeSnapshot(rid, `s${i}`));
    }
    store.pruneCache(new Set([keep]));
    const keys = Object.keys(store.get().snapshotsByRoot);
    assert.deepEqual(keys.sort(), [r1, keep].sort());
  });

  it("maintains strict zh-CN / en-US key parity", () => {
    assert.deepEqual(Object.keys(zhCN).sort(), Object.keys(enUS).sort());
  });
});
