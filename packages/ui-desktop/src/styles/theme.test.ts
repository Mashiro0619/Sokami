// Tests for the constraints the theme stylesheet must keep: token set, light/dark parity, window colours.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const COLOR_TOKENS = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--border",
  "--input",
  "--ring",
  "--sidebar",
  "--sidebar-foreground",
  "--sidebar-accent",
  "--sidebar-accent-foreground",
  "--sidebar-border",
  "--success",
  "--warning",
  "--link",
  "--agent-1",
  "--agent-2",
  "--agent-3",
  "--agent-4",
  "--agent-5",
  "--agent-6",
];

const DIFF_TOKENS = [
  "--diff-add-bg",
  "--diff-add-gutter",
  "--diff-del-bg",
  "--diff-del-gutter",
  "--diff-hunk-bg",
  "--diff-select-bg",
];

const EDITOR_SYNTAX_TOKENS = [
  "--cm-tok-keyword",
  "--cm-tok-string",
  "--cm-tok-number",
  "--cm-tok-comment",
  "--cm-tok-type",
  "--cm-tok-function",
  "--cm-tok-property",
  "--cm-tok-operator",
  "--cm-tok-meta",
];

const ALL_THEME_TOKENS = [...COLOR_TOKENS, ...DIFF_TOKENS, ...EDITOR_SYNTAX_TOKENS];

const css = readFileSync(new URL("./theme.css", import.meta.url), "utf8");

function declarations(selector: string): Map<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  assert.notEqual(start, -1, `missing block ${selector}`);
  const block = css.slice(start, css.indexOf("\n}", start));
  const out = new Map<string, string>();
  for (const match of block.matchAll(/^\s*(--[a-z0-9-]+):\s*(.+);$/gm)) {
    out.set(String(match[1]), String(match[2]));
  }
  return out;
}

const light = declarations(":root");
const dark = declarations(".dark");

test(":root holds exactly the documented colour tokens plus --radius", () => {
  assert.deepEqual([...light.keys()].sort(), [...ALL_THEME_TOKENS, "--radius"].sort());
});

test(".dark redefines exactly the colour tokens", () => {
  assert.deepEqual([...dark.keys()].sort(), [...ALL_THEME_TOKENS].sort());
});

test("every colour token is mapped to a Tailwind colour", () => {
  for (const token of COLOR_TOKENS) {
    assert.ok(css.includes(`--color-${token.slice(2)}: var(${token});`), token);
  }
  for (const token of DIFF_TOKENS) {
    assert.ok(css.includes(`var(${token});`), token);
  }
});

test("the two tokens the main process mirrors are six-digit lowercase hex in both themes", () => {
  for (const block of [light, dark]) {
    for (const token of ["--sidebar", "--sidebar-foreground"]) {
      assert.match(String(block.get(token)), /^#[0-9a-f]{6}$/, token);
    }
  }
});
