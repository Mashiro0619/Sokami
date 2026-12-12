import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isShellFenceLanguage,
  parseCodeFenceMeta,
  quoteCodeFence,
  shouldShowCodeLineNumbers,
  trimTrailingNewlines,
} from "./code-fence.ts";

test("parseCodeFenceMeta parses language, explicit title, startLine, and highlight ranges", () => {
  const meta = parseCodeFenceMeta("language-ts", 'title="app/api/chat/route.ts" startLine=10 {6-9,12}');
  assert.equal(meta.language, "ts");
  assert.equal(meta.title, "app/api/chat/route.ts");
  assert.equal(meta.startLine, 10);
  assert.equal(meta.noLineNumbers, false);
  assert.deepEqual([...meta.highlightedLines], [6, 7, 8, 9, 12]);
});

test("parseCodeFenceMeta accepts bare file path and noLineNumbers flag", () => {
  const meta = parseCodeFenceMeta("language-tsx", "src/components/app.tsx noLineNumbers");
  assert.equal(meta.language, "tsx");
  assert.equal(meta.title, "src/components/app.tsx");
  assert.equal(meta.startLine, undefined);
  assert.equal(meta.noLineNumbers, true);
  assert.equal(meta.highlightedLines.size, 0);
});

test("parseCodeFenceMeta ignores key=value flags when detecting bare filenames and caps huge ranges", () => {
  const meta = parseCodeFenceMeta("language-js", "showLineNumbers=true {1-50000}");
  assert.equal(meta.title, null);
  assert.equal(meta.highlightedLines.size, 1001);
  assert.equal(meta.highlightedLines.has(1), true);
  assert.equal(meta.highlightedLines.has(1001), true);
  assert.equal(meta.highlightedLines.has(1002), false);
});

test("isShellFenceLanguage recognizes shell and terminal languages", () => {
  assert.equal(isShellFenceLanguage("bash"), true);
  assert.equal(isShellFenceLanguage("PowerShell"), true);
  assert.equal(isShellFenceLanguage("sh"), true);
  assert.equal(isShellFenceLanguage("typescript"), false);
  assert.equal(isShellFenceLanguage(""), false);
});

test("trimTrailingNewlines removes trailing newlines while keeping internal blank lines", () => {
  assert.equal(trimTrailingNewlines("a\n\nb\n\n"), "a\n\nb");
  assert.equal(trimTrailingNewlines("single"), "single");
  assert.equal(trimTrailingNewlines("\n"), "");
});

test("shouldShowCodeLineNumbers hides numbers on single-line, quiet, or noLineNumbers blocks", () => {
  const plain = parseCodeFenceMeta("language-js", "");
  assert.equal(shouldShowCodeLineNumbers(plain, 1, false), false);
  assert.equal(shouldShowCodeLineNumbers(plain, 3, false), true);
  assert.equal(shouldShowCodeLineNumbers(plain, 3, true), false);

  const explicitStart = parseCodeFenceMeta("language-js", "startLine=5");
  assert.equal(shouldShowCodeLineNumbers(explicitStart, 1, false), true);

  const disabled = parseCodeFenceMeta("language-js", "startLine=5 noLineNumbers");
  assert.equal(shouldShowCodeLineNumbers(disabled, 5, false), false);
});

test("quoted source cannot close its own fence", () => {
  assert.equal(quoteCodeFence("a"), "```");
  assert.equal(quoteCodeFence("```js\n~~~~~~\n```"), "~~~~~~~");
});
