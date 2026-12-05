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

function parseHex(value: string | undefined, name: string): readonly [number, number, number] {
  assert.ok(value !== undefined && /^#[0-9a-f]{6}$/.test(value), `${name} must be #rrggbb, got ${String(value)}`);
  return [
    Number.parseInt(value.slice(1, 3), 16),
    Number.parseInt(value.slice(3, 5), 16),
    Number.parseInt(value.slice(5, 7), 16),
  ];
}

function mixRgb(
  fg: readonly [number, number, number],
  bg: readonly [number, number, number],
  alpha: number,
): readonly [number, number, number] {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function luminance(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb.map((channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("text, status, and focus ring tokens satisfy WCAG 2.1 AA contrast ratios", () => {
  const lBg = parseHex(light.get("--background"), "light --background");
  const lSidebar = parseHex(light.get("--sidebar"), "light --sidebar");
  const lMuted = parseHex(light.get("--muted"), "light --muted");
  const lSidebarAccent = parseHex(light.get("--sidebar-accent"), "light --sidebar-accent");
  const lAccent = parseHex(light.get("--accent"), "light --accent");
  const lFg = parseHex(light.get("--foreground"), "light --foreground");
  const lMutedFg = parseHex(light.get("--muted-foreground"), "light --muted-foreground");
  const lDestructive = parseHex(light.get("--destructive"), "light --destructive");
  const lSuccess = parseHex(light.get("--success"), "light --success");
  const lWarning = parseHex(light.get("--warning"), "light --warning");
  const lLink = parseHex(light.get("--link"), "light --link");
  const lRing = parseHex(light.get("--ring"), "light --ring");

  for (const [label, fg, bg, min] of [
    ["light foreground / accent", lFg, lAccent, 4.5],
    ["light muted-foreground / background", lMutedFg, lBg, 4.5],
    ["light muted-foreground / sidebar", lMutedFg, lSidebar, 4.5],
    ["light muted-foreground / muted", lMutedFg, lMuted, 4.5],
    ["light muted-foreground / sidebar-accent", lMutedFg, lSidebarAccent, 4.5],
    ["light muted-foreground / accent", lMutedFg, lAccent, 4.5],
    ["light destructive / background", lDestructive, lBg, 4.5],
    ["light destructive / destructive-10", lDestructive, mixRgb(lDestructive, lBg, 0.1), 4.5],
    ["light destructive / destructive-20", lDestructive, mixRgb(lDestructive, lBg, 0.2), 4.5],
    ["light success / background", lSuccess, lBg, 4.5],
    ["light warning / background", lWarning, lBg, 4.5],
    ["light link / background", lLink, lBg, 4.5],
    ["light ring / background", lRing, lBg, 3.0],
    ["light ring / sidebar", lRing, lSidebar, 3.0],
  ] as const) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= min, `${label}: ${ratio.toFixed(2)}:1 < ${min}:1`);
  }

  const dBg = parseHex(dark.get("--background"), "dark --background");
  const dCard = parseHex(dark.get("--card"), "dark --card");
  const dMuted = parseHex(dark.get("--muted"), "dark --muted");
  const dAccent = parseHex(dark.get("--accent"), "dark --accent");
  const dFg = parseHex(dark.get("--foreground"), "dark --foreground");
  const dMutedFg = parseHex(dark.get("--muted-foreground"), "dark --muted-foreground");
  const dDestructive = parseHex(dark.get("--destructive"), "dark --destructive");
  const dSuccess = parseHex(dark.get("--success"), "dark --success");
  const dWarning = parseHex(dark.get("--warning"), "dark --warning");
  const dLink = parseHex(dark.get("--link"), "dark --link");
  const dRing = parseHex(dark.get("--ring"), "dark --ring");

  for (const [label, fg, bg, min] of [
    ["dark foreground / accent", dFg, dAccent, 4.5],
    ["dark muted-foreground / background", dMutedFg, dBg, 4.5],
    ["dark muted-foreground / card", dMutedFg, dCard, 4.5],
    ["dark muted-foreground / muted", dMutedFg, dMuted, 4.5],
    ["dark muted-foreground / accent", dMutedFg, dAccent, 4.5],
    ["dark destructive / card", dDestructive, dCard, 4.5],
    ["dark destructive / destructive-20", dDestructive, mixRgb(dDestructive, dCard, 0.2), 4.5],
    ["dark success / card", dSuccess, dCard, 4.5],
    ["dark warning / card", dWarning, dCard, 4.5],
    ["dark link / card", dLink, dCard, 4.5],
    ["dark ring / background", dRing, dBg, 3.0],
    ["dark ring / card", dRing, dCard, 3.0],
  ] as const) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= min, `${label}: ${ratio.toFixed(2)}:1 < ${min}:1`);
  }
});
