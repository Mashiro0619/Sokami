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

  it("completes adversarial ReDoS backtick payloads (n=4000) in linear time (<50ms)", () => {
    const payloads = [
      `${"`".repeat(4000)}x`,
      `${"``a ".repeat(2000)}\``,
      `${"`a".repeat(4000)}`,
      Array.from({ length: 120 }, (_, i) => `${"`".repeat(i + 1)}a`).join(""),
    ];

    for (const payload of payloads) {
      const t0 = performance.now();
      const { html } = renderSafeMarkdown(payload, "Copy");
      const elapsedMs = performance.now() - t0;
      assert.ok(html.length > 0);
      assert.ok(
        elapsedMs < 50,
        `expected linear <50ms for payload len=${payload.length}, took ${elapsedMs.toFixed(1)}ms`,
      );
    }
  });
});
