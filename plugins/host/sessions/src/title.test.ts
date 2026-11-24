// Tests for titles: the default title from a message and the tidying of a generated one.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantBlock } from "@sokami/host-models/protocol";
import { defaultTitle, firstGraphemes, normalizeTitle } from "./title.ts";

function text(...parts: string[]): AssistantBlock[] {
  return parts.map((part) => ({ type: "text", text: part }));
}

test("firstGraphemes counts what a reader sees as one character", () => {
  assert.equal(firstGraphemes("abc", 2), "ab");
  assert.equal(firstGraphemes("abc", 3), "abc");
  assert.equal(firstGraphemes("abc", 10), "abc");
  assert.equal(firstGraphemes("abc", 0), "");
  // A family emoji is seven code points, an accented letter two.
  assert.equal(firstGraphemes("👨‍👩‍👧x", 1), "👨‍👩‍👧");
  assert.equal(firstGraphemes("éa", 1), "é");
});

test("the default title collapses whitespace and trims", () => {
  assert.equal(defaultTitle("  fix\r\n\r\nthe \t build  "), "fix the build");
  assert.equal(defaultTitle("一　二"), "一 二");
  assert.equal(defaultTitle("short"), "short");
});

test("the default title is the first 30 graphemes, without an ellipsis", () => {
  assert.equal(defaultTitle("a".repeat(31)), "a".repeat(30));
  assert.equal(defaultTitle("字".repeat(40)), "字".repeat(30));
  assert.equal(defaultTitle("👨‍👩‍👧".repeat(31)), "👨‍👩‍👧".repeat(30));
  // The cut can land after a space; the title does not end with it.
  assert.equal(defaultTitle(`${"a".repeat(29)} b`), "a".repeat(29));
});

test("a generated title is the first line that is not blank, of the text blocks joined", () => {
  assert.equal(normalizeTitle(text("Sorting ", "a list"), 60), "Sorting a list");
  assert.equal(normalizeTitle(text("\n  \n  Sorting a list  \nAnd an explanation"), 60), "Sorting a list");
  assert.equal(normalizeTitle(text("Sorting a list\r\nmore"), 60), "Sorting a list");
  assert.equal(
    normalizeTitle(
      [
        { type: "thinking", text: "The user wants a title\n" },
        { type: "text", text: "Sorting" },
      ],
      60,
    ),
    "Sorting",
  );
});

test("one pair of quotes around the line is removed", () => {
  for (const [open, close] of [
    ['"', '"'],
    ["'", "'"],
    ["`", "`"],
    ["“", "”"],
    ["‘", "’"],
    ["「", "」"],
    ["『", "』"],
  ]) {
    assert.equal(normalizeTitle(text(`${open} Sorting a list ${close}`), 60), "Sorting a list", `${open}…${close}`);
  }
  // Only a pair, only once, only around the whole line.
  assert.equal(normalizeTitle(text('""Sorting""'), 60), '"Sorting"');
  assert.equal(normalizeTitle(text('"Sorting'), 60), '"Sorting');
  assert.equal(normalizeTitle(text('“Sorting"'), 60), '“Sorting"');
  assert.equal(normalizeTitle(text('Sorting "a" list'), 60), 'Sorting "a" list');
  assert.equal(normalizeTitle(text('"'), 60), '"');
});

test("a long generated title is cut by graphemes and loses the space at the cut", () => {
  assert.equal(normalizeTitle(text("abcdef"), 4), "abcd");
  assert.equal(normalizeTitle(text("abc def"), 4), "abc");
  assert.equal(normalizeTitle(text("字".repeat(70)), 60), "字".repeat(60));
  assert.equal(normalizeTitle(text("👨‍👩‍👧".repeat(3)), 2), "👨‍👩‍👧".repeat(2));
});

test("nothing usable gives an empty title", () => {
  assert.equal(normalizeTitle([], 60), "");
  assert.equal(normalizeTitle(text(" \n\t\n  "), 60), "");
  assert.equal(normalizeTitle([{ type: "thinking", text: "A title" }], 60), "");
  assert.equal(normalizeTitle(text('""'), 60), "");
  assert.equal(normalizeTitle(text("「  」"), 60), "");
});
