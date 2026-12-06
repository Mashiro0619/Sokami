import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFileTree, hasNestedFolders } from "./file-tree.ts";

test("hasNestedFolders detects subdirectory paths across POSIX and Windows separators", () => {
  assert.equal(
    hasNestedFolders(["README.md", "package.json"], (x) => x),
    false,
  );
  assert.equal(
    hasNestedFolders(["README.md", "src/index.ts"], (x) => x),
    true,
  );
  assert.equal(
    hasNestedFolders(["src\\main\\app.ts"], (x) => x),
    true,
  );
});

test("buildFileTree compacts single-child folders and orders folders before files", () => {
  const items = [
    "README.md",
    "packages/ui-desktop/src/button.tsx",
    "packages/ui-desktop/src/card.tsx",
    "apps\\desktop\\index.ts",
    "CHANGELOG.md",
  ];
  const tree = buildFileTree(items, (x) => x);
  assert.deepEqual(
    tree.map((node) => `${node.kind}:${node.name}`),
    ["folder:apps/desktop", "folder:packages/ui-desktop/src", "file:CHANGELOG.md", "file:README.md"],
  );
  const pkgFolder = tree[1];
  assert.equal(pkgFolder?.kind, "folder");
  assert.deepEqual(
    pkgFolder.children.map((node) => node.name),
    ["button.tsx", "card.tsx"],
  );
});

test("buildFileTree keeps intermediate folder uncompacted when it also contains files", () => {
  const tree = buildFileTree(["src/index.ts", "src/components/button.tsx"], (x) => x);
  assert.equal(tree.length, 1);
  const src = tree[0];
  assert.equal(src?.kind, "folder");
  assert.equal(src.name, "src");
  assert.deepEqual(
    src.children.map((n) => `${n.kind}:${n.name}`),
    ["folder:components", "file:index.ts"],
  );
});

test("splitSegments ignores dot segments so ./README.md stays at root", () => {
  assert.equal(
    hasNestedFolders(["./README.md", ".\\package.json"], (x) => x),
    false,
  );
  const tree = buildFileTree(["./README.md", "./src/./index.ts"], (x) => x);
  assert.deepEqual(
    tree.map((node) => `${node.kind}:${node.name}`),
    ["folder:src", "file:README.md"],
  );
});
