import assert from "node:assert/strict";
import { test } from "node:test";
import { decorationInput } from "./diff-decorations.ts";
import { DIFF_BLOCK_ROWS, diffSelectionLines, findDiffRow, indexDiff, visibleDiffGroups } from "./diff-window.ts";
import { buildUnifiedIntraLineMap, computeDiffContextGaps } from "./diff-word.ts";

const count = DIFF_BLOCK_ROWS * 20;
const removed = Array.from({ length: count }, (_, i) => `-let before = ${i};`);
const added = Array.from({ length: count }, (_, i) => `+let after = ${i};`);
const hunks = [
  {
    oldStart: 1,
    oldLines: count,
    newStart: 1,
    newLines: count,
    lines: [...removed, ...added, "\\ No newline at end of file"],
  },
  { oldStart: count * 2 + 1, oldLines: 1, newStart: count * 2 + 1, newLines: 1, lines: ["-old", "+new"] },
];
const gaps = computeDiffContextGaps(hunks);

test("only the viewed rows and their actual offscreen counterparts enter word comparison", () => {
  const { sections } = indexDiff(hunks, false, gaps, {});
  const groups = visibleDiffGroups(sections, count + 1, count + DIFF_BLOCK_ROWS + 1);
  const input = decorationInput(groups, "typescript", "github-dark");
  assert.equal(input.lines.length, DIFF_BLOCK_ROWS);
  assert.equal(input.unified.length, 2 * DIFF_BLOCK_ROWS);
  assert.equal(input.unified[0]?.content, "let before = 0;");
  assert.equal(input.unified[1]?.content, "let after = 0;");
  assert.equal(groups[0]?.showHeader, false);
  const marks = buildUnifiedIntraLineMap(input.unified);
  assert.deepEqual(marks.get("add:x:1"), [{ start: 4, end: 9 }]);
  const whole = visibleDiffGroups(sections, 0, 2 * count + 1);
  assert.equal(whole[0]?.pairs.length, 2 * count);
});

for (const split of [true, false]) {
  test(`gap expansion preserves original hunk and full Shift+Click range in ${split ? "split" : "unified"} mode`, () => {
    const gap = gaps.get(1);
    assert.ok(gap);
    const expanded = Array.from({ length: gap.lineCount }, (_, i) => String(i));
    const { sections, count: rows } = indexDiff(hunks, split, gaps, { [gap.gapKey]: expanded });
    const second = sections[1];
    assert.ok(second);
    const hidden = visibleDiffGroups(sections, second.start + 48, second.start + 60);
    assert.equal(hidden[0]?.showHeader, false);
    assert.equal(hidden[0]?.expanded[0], "48");
    assert.equal(hidden[0]?.gapOffset, 48);
    const end = visibleDiffGroups(sections, second.header - 1, rows);
    assert.equal(end[0]?.hunkIndex, 1);
    assert.equal(end[0]?.hunk, hunks[1]);
    assert.equal(end[0]?.showHeader, true);
    assert.deepEqual(end[0]?.expanded, [String(gap.lineCount - 1)]);
    assert.equal(findDiffRow(sections, "new", 2 * count + 1), rows - 1);
    assert.deepEqual(
      diffSelectionLines(sections, "old", 2, count),
      removed.slice(1).map((line) => line.slice(1)),
    );
    assert.equal(diffSelectionLines(sections, "new", 1, 2 * count + 1), null);
  });
}
