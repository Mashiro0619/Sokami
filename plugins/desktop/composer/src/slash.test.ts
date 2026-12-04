import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  detectMentionAtCursor,
  findSessionMentionBeforeCursor,
  formatExternalMention,
  formatSessionMention,
} from "./mention.ts";
import { applySlashReplacement, detectSlashAtCursor, scoreSlashMatch } from "./slash.ts";

describe("composer slash trigger", () => {
  it("detects `/` at start of input and ignores mid-sentence or path slashes", () => {
    assert.deepEqual(detectSlashAtCursor("/", 1), { start: 0, end: 1, query: "" });
    assert.deepEqual(detectSlashAtCursor("/compact", 8), { start: 0, end: 8, query: "compact" });
    assert.deepEqual(detectSlashAtCursor("  /mcp:gh:pr", 12), { start: 2, end: 12, query: "mcp:gh:pr" });
    assert.deepEqual(detectSlashAtCursor("/压缩", 3), { start: 0, end: 3, query: "压缩" });
    assert.equal(detectSlashAtCursor("/foo/bar", 8), null);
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

  it("handles CJK `@` mentions without matching emails, quotes spaced external tokens, and finds atomic `@session` spans", () => {
    assert.deepEqual(detectMentionAtCursor("请看@src/a.ts", 11), {
      start: 2,
      end: 11,
      query: "src/a.ts",
      quoted: false,
    });
    assert.equal(detectMentionAtCursor("user@example.com", 16), null);
    assert.equal(formatExternalMention("mcp:docs:my file.md"), '@"mcp:docs:my file.md" ');
    assert.equal(formatExternalMention("mcp:docs:readme.md"), "@mcp:docs:readme.md ");
    const token = formatSessionMention("ses_123", "设计讨论");
    const text = `参考 ${token}`;
    assert.deepEqual(findSessionMentionBeforeCursor(text, text.length), { start: 3, end: text.length });
  });
});
