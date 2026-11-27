import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applySlashReplacement, detectSlashAtCursor, scoreSlashMatch } from "./slash.ts";

describe("composer slash trigger", () => {
  it("detects `/` at start of input and ignores mid-sentence or path slashes", () => {
    assert.deepEqual(detectSlashAtCursor("/", 1), { start: 0, end: 1, query: "" });
    assert.deepEqual(detectSlashAtCursor("/compact", 8), { start: 0, end: 8, query: "compact" });
    assert.deepEqual(detectSlashAtCursor("  /mcp:gh:pr", 12), { start: 2, end: 12, query: "mcp:gh:pr" });
    assert.equal(detectSlashAtCursor("check src/index.ts", 18), null);
    assert.equal(detectSlashAtCursor("/skill arg", 10), null);
    assert.equal(detectSlashAtCursor("/compact", 3), null);
  });

  it("replaces slash span cleanly and ranks exact/prefix matches highest", () => {
    const slash = detectSlashAtCursor("/sk", 3);
    assert.ok(slash !== null);
    const applied = applySlashReplacement("/sk", slash, "/skill-one ");
    assert.deepEqual(applied, { text: "/skill-one ", cursor: 11 });

    assert.ok(scoreSlashMatch("compact", "压缩上下文", "comp") > scoreSlashMatch("other", "compact context", "comp"));
    assert.equal(scoreSlashMatch("compact", "压缩上下文", "zzz"), -1);
  });
});
