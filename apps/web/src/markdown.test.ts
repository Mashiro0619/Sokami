import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderSafeMarkdown, stashInlineCodeSpans } from "./markdown.ts";

describe("F-P2-25: linear O(N) CommonMark backtick inline code scanner", () => {
  it("matches exact CommonMark backtick run lengths and skips nested/unmatched backticks", () => {
    const stashed: string[] = [];
    const out = stashInlineCodeSpans("before `` `not-close` $x+y$ `` middle ```unclosed after `$a$` end", (m) => {
      stashed.push(m);
      return `<CODE_${stashed.length - 1}>`;
    });
    assert.deepEqual(stashed, ["`` `not-close` $x+y$ ``", "`$a$`"]);
    assert.equal(out, "before <CODE_0> middle ```unclosed after <CODE_1> end");
    assert.equal(renderSafeMarkdown("`` `$x+y$` `` and plain text", "Copy").hasMath, false);
    assert.equal(renderSafeMarkdown("`` `$x+y$` `` and real $x+y$", "Copy").hasMath, true);
  });

  it("completes adversarial ReDoS backtick payloads (n=4000) in linear time without backtracking", () => {
    const payloads = [
      `${"`".repeat(4000)}x`,
      `${"``a ".repeat(2000)}\``,
      `${"`a".repeat(4000)}`,
      Array.from({ length: 120 }, (_, i) => `${"`".repeat(i + 1)}a`).join(""),
    ];

    // Warm up JIT / marked cache so parallel CI CPU load does not skew cold-start timings.
    stashInlineCodeSpans("`warmup`", (m) => m);
    renderSafeMarkdown("`warmup`", "Copy");

    for (const payload of payloads) {
      const s0 = performance.now();
      const stashed = stashInlineCodeSpans(payload, (m) => m);
      const scanMs = performance.now() - s0;
      assert.ok(stashed.length > 0);
      assert.ok(
        scanMs < 50,
        `expected linear scanner <50ms for payload len=${payload.length}, took ${scanMs.toFixed(1)}ms`,
      );

      const t0 = performance.now();
      const { html } = renderSafeMarkdown(payload, "Copy");
      const elapsedMs = performance.now() - t0;
      assert.ok(html.length > 0);
      assert.ok(
        elapsedMs < 500,
        `expected full render <500ms (no ReDoS) for payload len=${payload.length}, took ${elapsedMs.toFixed(1)}ms`,
      );
    }
  });
});
