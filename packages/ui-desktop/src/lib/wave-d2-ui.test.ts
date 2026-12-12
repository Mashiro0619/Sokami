import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildSplitRows, buildUnifiedRows } from "./diff-rows.ts";
import {
  buildSplitIntraLineMap,
  buildUnifiedIntraLineMap,
  computeDiffContextGaps,
  computeIntraLineDiff,
} from "./diff-word.ts";
import { parseGenUiSpec } from "./genui-spec.ts";

describe("Wave D2 UI helpers (GenUI spec + DiffView word diff & gaps)", () => {
  it("parses RFC-6902 streaming JSONL patches and rejects cyclic, prototype-polluted, and oversized specs", () => {
    const patchStream = [
      '{"op":"add","path":"/root","value":"card1"}',
      '{"op":"add","path":"/elements/card1","value":{"type":"Card","props":{"title":"Build"},"children":["m1"]}}',
      '{"op":"add","path":"/elements/m1","value":{"type":"Metric","props":{"label":"Tests","value":"58/58"}}}',
      '{"op":"add","path":"/elements/partial","value":{"type":"Tex', // truncated mid-stream!
    ].join("\n");

    const streaming = parseGenUiSpec(patchStream, true);
    assert.equal(streaming.isPatchStream, true);
    assert.equal(streaming.patchCount, 3);
    assert.equal(streaming.spec?.root, "card1");
    assert.ok(streaming.spec?.elements.m1 !== undefined);

    const completeNested = parseGenUiSpec(
      JSON.stringify({
        type: "Card",
        props: { title: "Summary" },
        children: [{ type: "Badge", props: { text: "Pass" } }],
      }),
      false,
    );
    assert.equal(completeNested.isPatchStream, false);
    assert.ok(completeNested.spec !== null);
    assert.equal(typeof completeNested.spec.root, "string");

    // Reject prototype key lookup (`root: "toString"` or `"constructor"`).
    assert.equal(parseGenUiSpec(JSON.stringify({ root: "toString", elements: { a: { type: "Text" } } })).spec, null);
    assert.equal(parseGenUiSpec(JSON.stringify({ root: "constructor", elements: { a: { type: "Text" } } })).spec, null);

    // Reject cyclic element references.
    assert.equal(
      parseGenUiSpec(
        JSON.stringify({
          root: "a",
          elements: {
            a: { type: "Stack", children: ["b"] },
            b: { type: "Stack", children: ["a"] },
          },
        }),
      ).spec,
      null,
    );

    // Reject malformed children / props types.
    assert.equal(
      parseGenUiSpec(
        JSON.stringify({
          root: "a",
          elements: { a: { type: "Text", props: "not-an-object" } },
        }),
      ).spec,
      null,
    );

    // Reject oversized nested trees (>200 elements) before flattening.
    const hugeNested = {
      type: "Stack",
      children: Array.from({ length: 205 }, (_, i) => ({ type: "Text", props: { text: `item-${i}` } })),
    };
    assert.equal(parseGenUiSpec(JSON.stringify(hugeNested)).spec, null);

    // Reject `@json-render/react` `repeat` directives, `copy`/`move` RFC-6902 patches, and DAG-reused heavy tables.
    assert.equal(
      parseGenUiSpec(
        JSON.stringify({
          root: "r",
          elements: { r: { type: "Stack", repeat: { statePath: "/items" }, children: [] } },
        }),
      ).spec,
      null,
    );
    assert.equal(
      parseGenUiSpec(
        [
          '{"op":"add","path":"/root","value":"r"}',
          '{"op":"add","path":"/elements/r","value":{"type":"Text","props":{"text":"ok"}}}',
          '{"op":"copy","from":"/elements/r","path":"/elements/r2"}',
        ].join("\n"),
      ).spec,
      null,
    );
    assert.equal(
      parseGenUiSpec(
        JSON.stringify({
          root: "r",
          elements: {
            r: { type: "Stack", children: Array.from({ length: 20 }, () => "tbl") },
            tbl: {
              type: "Table",
              columns: [],
              props: {
                columns: Array.from({ length: 20 }, (_, i) => `c${i}`),
                rows: Array.from({ length: 10 }, () => Array.from({ length: 20 }, () => "x")),
              },
            },
          },
        }),
      ).spec,
      null,
    );
  });

  it("computes unified & memoized split intra-line word diff ranges and suppresses unrelated lines", () => {
    const res = computeIntraLineDiff("const timeout = 15000;", "const timeout = 30000;");
    assert.deepEqual(res.oldHighlights, [{ start: 16, end: 21 }]);
    assert.deepEqual(res.newHighlights, [{ start: 16, end: 21 }]);

    const unrelated = computeIntraLineDiff("alpha beta gamma delta", "12345 67890 !@#$% ^&*()");
    assert.deepEqual(unrelated.oldHighlights, []);
    assert.deepEqual(unrelated.newHighlights, []);

    const hunk = {
      oldStart: 10,
      oldLines: 2,
      newStart: 10,
      newLines: 2,
      lines: [" const a = 1;", "-const b = oldName;", "+const b = newName;"],
    };
    const unified = buildUnifiedRows(hunk);
    const intra = buildUnifiedIntraLineMap(unified);
    assert.deepEqual(intra.get("del:11:x"), [{ start: 10, end: 17 }]);
    assert.deepEqual(intra.get("add:x:11"), [{ start: 10, end: 17 }]);

    const split = buildSplitRows(hunk);
    const splitIntra = buildSplitIntraLineMap(split);
    assert.deepEqual(splitIntra.get("11:del|11:add"), {
      oldHighlights: [{ start: 10, end: 17 }],
      newHighlights: [{ start: 10, end: 17 }],
    });
  });

  it("computes hidden line gaps before and between diff hunks including -U0 pure insertions", () => {
    const gaps = computeDiffContextGaps([
      { oldStart: 12, oldLines: 3, newStart: 12, newLines: 3, lines: [" a", "-b", "+c", " d"] },
      { oldStart: 30, oldLines: 2, newStart: 30, newLines: 2, lines: [" x", " y"] },
    ]);
    assert.equal(gaps.get(0)?.lineCount, 11);
    assert.equal(gaps.get(0)?.oldStart, 1);
    assert.equal(gaps.get(1)?.lineCount, 15);
    assert.equal(gaps.get(1)?.oldStart, 15);
    assert.equal(gaps.get(1)?.oldEnd, 29);

    // `-U0` pure insertion after line 5 (`oldLines = 0`): next untouched old line is 6 (NOT 5).
    const u0Gaps = computeDiffContextGaps([
      { oldStart: 5, oldLines: 0, newStart: 6, newLines: 2, lines: ["+a", "+b"] },
      { oldStart: 10, oldLines: 1, newStart: 12, newLines: 1, lines: ["-old", "+new"] },
    ]);
    assert.equal(u0Gaps.get(1)?.oldStart, 6);
    assert.equal(u0Gaps.get(1)?.oldEnd, 9);
    assert.equal(u0Gaps.get(1)?.newStart, 8);
    assert.equal(u0Gaps.get(1)?.newEnd, 11);
    assert.equal(u0Gaps.get(1)?.lineCount, 4);
  });
});
