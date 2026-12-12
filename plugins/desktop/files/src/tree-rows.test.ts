import assert from "node:assert/strict";
import test from "node:test";
import { flattenTree, nextTreeFocus, visibleDirectories } from "./tree-rows.ts";

test("collapsing an ancestor removes descendants from visible subscriptions without losing expansion intent", () => {
  const expanded = ["src/sub", "src/sub/deep", "other", "other/child", "s"];
  assert.deepEqual(visibleDirectories(expanded), ["other", "other/child", "s"]);
  assert.deepEqual(visibleDirectories(["src", ...expanded]), ["src", ...expanded]);
});

test("right enters children only, left returns to parent, Home and End include the paging control", () => {
  const entry = (relPath: string) => ({ name: relPath, relPath, path: relPath, kind: "dir" as const });
  const tree = flattenTree(
    {
      "": {
        status: "ready",
        entries: [entry("empty"), entry("src"), entry("other")],
        next: { offset: 3, version: "x" },
      },
      empty: { status: "ready", entries: [] },
      src: { status: "ready", entries: [entry("src/lib")] },
    },
    new Set(["empty", "src"]),
  );
  const focus = (path: string, command: string) => tree.rows[nextTreeFocus(tree, path, command) ?? -1]?.key;
  assert.equal(focus("empty", "ArrowRight"), undefined);
  assert.equal(focus("empty", "ArrowDown"), "src");
  assert.equal(focus("src", "ArrowRight"), "src/lib");
  assert.equal(focus("src/lib", "ArrowLeft"), "src");
  assert.equal(focus("src/lib", "Home"), "empty");
  assert.equal(focus("src/lib", "End"), "\0");
  assert.equal(focus("\0", "ArrowUp"), "other");
});
