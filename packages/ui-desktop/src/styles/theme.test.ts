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
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
  "--sidebar",
  "--sidebar-foreground",
  "--sidebar-primary",
  "--sidebar-primary-foreground",
  "--sidebar-accent",
  "--sidebar-accent-foreground",
  "--sidebar-border",
  "--sidebar-ring",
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
    ["light success / success-10", lSuccess, mixRgb(lSuccess, lBg, 0.1), 4.5],
    ["light success / success-20", lSuccess, mixRgb(lSuccess, lBg, 0.2), 4.5],
    ["light warning / background", lWarning, lBg, 4.5],
    ["light warning / warning-10", lWarning, mixRgb(lWarning, lBg, 0.1), 4.5],
    ["light warning / warning-20", lWarning, mixRgb(lWarning, lBg, 0.2), 4.5],
    ["light link / background", lLink, lBg, 4.5],
    ["light ring / background", lRing, lBg, 3.0],
    ["light ring / sidebar", lRing, lSidebar, 3.0],
  ] as const) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= min, `${label}: ${ratio.toFixed(2)}:1 < ${min}:1`);
  }

  const dBg = parseHex(dark.get("--background"), "dark --background");
  const dCard = parseHex(dark.get("--card"), "dark --card");
  const dPopover = parseHex(dark.get("--popover"), "dark --popover");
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
    ["dark muted-foreground / popover", dMutedFg, dPopover, 4.5],
    ["dark muted-foreground / muted", dMutedFg, dMuted, 4.5],
    ["dark muted-foreground / accent", dMutedFg, dAccent, 4.5],
    ["dark destructive / card", dDestructive, dCard, 4.5],
    ["dark destructive / popover", dDestructive, dPopover, 4.5],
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

function parseOklchToSrgb(raw: string | undefined, name: string): readonly [number, number, number] {
  assert.ok(raw !== undefined, `missing ${name}`);
  const match = raw.trim().match(/^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/);
  assert.ok(match !== null, `expected opaque oklch() for ${name}, got ${raw}`);
  const L = Number(match[1]);
  const C = Number(match[2]);
  const H = (Number(match[3]) * Math.PI) / 180;
  const a = C * Math.cos(H);
  const b = C * Math.sin(H);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  const toSrgb = (lin: number): number => {
    const clamped = Math.min(1, Math.max(0, lin));
    const encoded = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
    return Math.round(encoded * 255);
  };
  return [
    toSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    toSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    toSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

function readPaletteVars(css: string, selector: string): Map<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match !== null, `missing block ${selector}`);
  const map = new Map<string, string>();
  for (const [, k, v] of (match[1] ?? "").matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    if (k !== undefined && v !== undefined) map.set(k, v.trim());
  }
  return map;
}

test("palettes.css defines light, dark, swatch rules and WCAG 2.1 AA contrast for all official non-neutral base colors", () => {
  const palettesCss = readFileSync(new URL("./palettes.css", import.meta.url), "utf8");
  const lDestructive = parseHex(light.get("--destructive"), "light --destructive");
  const dDestructive = parseHex(dark.get("--destructive"), "dark --destructive");
  assert.ok(palettesCss.includes('[data-palette-swatch="neutral"]'));

  for (const palette of ["stone", "zinc", "mauve", "olive", "mist", "taupe"]) {
    assert.ok(palettesCss.includes(`[data-palette-swatch="${palette}"]`), `missing swatch ${palette}`);
    const lv = readPaletteVars(palettesCss, `:root[data-base-color="${palette}"]`);
    const dv = readPaletteVars(palettesCss, `.dark[data-base-color="${palette}"]`);

    // Hover (--muted) and selected (--accent / --sidebar-accent) must stay visually distinct.
    assert.notEqual(lv.get("--accent"), lv.get("--muted"), `${palette} light --accent must differ from --muted`);
    assert.notEqual(
      lv.get("--sidebar-accent"),
      lv.get("--muted"),
      `${palette} light --sidebar-accent must differ from --muted`,
    );
    assert.notEqual(dv.get("--accent"), dv.get("--muted"), `${palette} dark --accent must differ from --muted`);
    assert.notEqual(
      dv.get("--sidebar-accent"),
      dv.get("--muted"),
      `${palette} dark --sidebar-accent must differ from --muted`,
    );

    const pLightBg = parseOklchToSrgb(lv.get("--background"), `${palette} light --background`);
    const pLightSidebar = parseOklchToSrgb(lv.get("--sidebar"), `${palette} light --sidebar`);
    const pLightMuted = parseOklchToSrgb(lv.get("--muted"), `${palette} light --muted`);
    const pLightAccent = parseOklchToSrgb(lv.get("--accent"), `${palette} light --accent`);
    const pLightSidebarAccent = parseOklchToSrgb(lv.get("--sidebar-accent"), `${palette} light --sidebar-accent`);
    const pLightFg = parseOklchToSrgb(lv.get("--foreground"), `${palette} light --foreground`);
    const pLightMutedFg = parseOklchToSrgb(lv.get("--muted-foreground"), `${palette} light --muted-foreground`);
    const pLightRing = parseOklchToSrgb(lv.get("--ring"), `${palette} light --ring`);
    const pLightSidebarRing = parseOklchToSrgb(lv.get("--sidebar-ring"), `${palette} light --sidebar-ring`);

    for (const [label, fg, bg, min] of [
      [`${palette} light fg/accent`, pLightFg, pLightAccent, 4.5],
      [`${palette} light muted-fg/bg`, pLightMutedFg, pLightBg, 4.5],
      [`${palette} light muted-fg/sidebar`, pLightMutedFg, pLightSidebar, 4.5],
      [`${palette} light muted-fg/muted`, pLightMutedFg, pLightMuted, 4.5],
      [`${palette} light muted-fg/accent`, pLightMutedFg, pLightAccent, 4.5],
      [`${palette} light muted-fg/sidebar-accent`, pLightMutedFg, pLightSidebarAccent, 4.5],
      [`${palette} light destructive/destructive-20`, lDestructive, mixRgb(lDestructive, pLightBg, 0.2), 4.5],
      [`${palette} light ring/bg`, pLightRing, pLightBg, 3.0],
      [`${palette} light sidebar-ring/sidebar`, pLightSidebarRing, pLightSidebar, 3.0],
    ] as const) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(ratio >= min, `${label}: ${ratio.toFixed(2)}:1 < ${min}:1`);
    }

    const pDarkBg = parseOklchToSrgb(dv.get("--background"), `${palette} dark --background`);
    const pDarkCard = parseOklchToSrgb(dv.get("--card"), `${palette} dark --card`);
    const pDarkSidebar = parseOklchToSrgb(dv.get("--sidebar"), `${palette} dark --sidebar`);
    const pDarkMuted = parseOklchToSrgb(dv.get("--muted"), `${palette} dark --muted`);
    const pDarkAccent = parseOklchToSrgb(dv.get("--accent"), `${palette} dark --accent`);
    const pDarkSidebarAccent = parseOklchToSrgb(dv.get("--sidebar-accent"), `${palette} dark --sidebar-accent`);
    const pDarkFg = parseOklchToSrgb(dv.get("--foreground"), `${palette} dark --foreground`);
    const pDarkMutedFg = parseOklchToSrgb(dv.get("--muted-foreground"), `${palette} dark --muted-foreground`);
    const pDarkRing = parseOklchToSrgb(dv.get("--ring"), `${palette} dark --ring`);
    const pDarkSidebarRing = parseOklchToSrgb(dv.get("--sidebar-ring"), `${palette} dark --sidebar-ring`);

    for (const [label, fg, bg, min] of [
      [`${palette} dark fg/accent`, pDarkFg, pDarkAccent, 4.5],
      [`${palette} dark muted-fg/bg`, pDarkMutedFg, pDarkBg, 4.5],
      [`${palette} dark muted-fg/card`, pDarkMutedFg, pDarkCard, 4.5],
      [`${palette} dark muted-fg/muted`, pDarkMutedFg, pDarkMuted, 4.5],
      [`${palette} dark muted-fg/accent`, pDarkMutedFg, pDarkAccent, 4.5],
      [`${palette} dark muted-fg/sidebar-accent`, pDarkMutedFg, pDarkSidebarAccent, 4.5],
      [`${palette} dark destructive/card`, dDestructive, pDarkCard, 4.5],
      [`${palette} dark destructive/destructive-20`, dDestructive, mixRgb(dDestructive, pDarkCard, 0.2), 4.5],
      [`${palette} dark ring/card`, pDarkRing, pDarkCard, 3.0],
      [`${palette} dark sidebar-ring/sidebar`, pDarkSidebarRing, pDarkSidebar, 3.0],
    ] as const) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(ratio >= min, `${label}: ${ratio.toFixed(2)}:1 < ${min}:1`);
    }
  }
});

test("typeset.css provides append-safe .typeset base and Sokami chat/compact/docs presets", () => {
  const typesetCss = readFileSync(new URL("./typeset.css", import.meta.url), "utf8");
  assert.ok(typesetCss.includes(".typeset {"));
  assert.ok(typesetCss.includes(".typeset-chat {"));
  assert.ok(typesetCss.includes(".typeset-compact {"));
  assert.ok(typesetCss.includes(".typeset-docs {"));
  assert.ok(typesetCss.includes(".typeset-scroll"));
});

test("streaming message enter animation avoids forwards/both fill-mode so GPU layers release cleanly", () => {
  const rule = css.match(/\[data-message-enter="true"\]\s*\{([^}]*)\}/);
  assert.ok(rule !== null, 'expected [data-message-enter="true"] rule in theme.css');
  const decl = rule[1] ?? "";
  assert.match(decl, /\bbackwards\b/);
  assert.doesNotMatch(decl, /\b(both|forwards)\b/);
});
