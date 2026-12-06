// Tests for the desktop plugin `theme`: light/dark resolution, custom font stacks, and live font model.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SystemFont } from "@sokami/desktop-native";
import { createStore } from "@sokami/store";
import {
  buildFontConfig,
  CJK_OVERRIDE_FAMILY,
  createFontModel,
  FONT_CSS_VARS,
  groupFontsForSlot,
  sanitizeFontName,
} from "./fonts.ts";
import { createThemeModel, resolveTheme } from "./model.ts";
import type { ResolvedTheme, ThemeMode } from "./types.ts";

function setup(
  initial: { mode?: ThemeMode; system?: ResolvedTheme; current?: ResolvedTheme } = {},
  failing: { token?: string; remember?: boolean; overlay?: boolean } = {},
) {
  const mode = createStore<ThemeMode | undefined>(initial.mode);
  const systemTheme = createStore<ResolvedTheme>(initial.system ?? "light");
  /** Everything the model did, in order. */
  const steps: string[] = [];
  const errors: { message: string; fields: Record<string, unknown> }[] = [];
  let dark = (initial.current ?? "light") === "dark";
  const colors = {
    light: { "--sidebar": "#fafafa", "--sidebar-foreground": "#0a0a0a" },
    dark: { "--sidebar": "#171717", "--sidebar-foreground": "#fafafa" },
  };
  const stop = createThemeModel({
    mode,
    systemTheme,
    current: initial.current ?? "light",
    setDark: (value) => {
      dark = value;
      steps.push(`class ${value ? "dark" : "light"}`);
    },
    readToken: (name) => {
      if (name === failing.token) throw new Error(`token "${name}" is not a color`);
      // Read after the class changed: the new theme's value.
      return colors[dark ? "dark" : "light"][name as "--sidebar" | "--sidebar-foreground"];
    },
    remember: (resolved) => {
      steps.push(`remember ${resolved}`);
      return failing.remember === true ? Promise.reject(new Error("remember broke")) : Promise.resolve();
    },
    setTitleBarOverlay: ({ color, symbolColor }) => {
      steps.push(`overlay ${color} ${symbolColor}`);
      return failing.overlay === true ? Promise.reject(new Error("overlay broke")) : Promise.resolve();
    },
    logError: (message, fields) => errors.push({ message, fields }),
  });
  return { mode, systemTheme, steps, errors, stop, isDark: () => dark };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("resolveTheme: every mode with both system themes; an unknown mode is not resolved", () => {
  assert.equal(resolveTheme("system", "light"), "light");
  assert.equal(resolveTheme("system", "dark"), "dark");
  assert.equal(resolveTheme("light", "light"), "light");
  assert.equal(resolveTheme("light", "dark"), "light");
  assert.equal(resolveTheme("dark", "light"), "dark");
  assert.equal(resolveTheme("dark", "dark"), "dark");
  assert.equal(resolveTheme(undefined, "light"), undefined);
  assert.equal(resolveTheme(undefined, "dark"), undefined);
});

test("a change does the four things once, in order; no change does none of them", () => {
  const { mode, steps } = setup({ mode: "light", system: "light", current: "light" });
  assert.deepEqual(steps, []);
  mode.set("dark");
  assert.deepEqual(steps, ["class dark", "remember dark", "overlay #171717 #fafafa"]);
  mode.set("dark");
  // Following a dark system is still dark.
  steps.length = 0;
  mode.set("light");
  assert.deepEqual(steps, ["class light", "remember light", "overlay #fafafa #0a0a0a"]);
});

test("start: nothing until the mode is known; then only a different result changes anything", () => {
  const same = setup({ system: "dark", current: "dark" });
  // The system changes before the settings arrived: not followed, the mode is not known yet.
  same.systemTheme.set("light");
  same.systemTheme.set("dark");
  assert.deepEqual(same.steps, []);
  same.mode.set("system");
  assert.deepEqual(same.steps, []);

  const different = setup({ system: "light", current: "dark" });
  different.mode.set("system");
  assert.deepEqual(different.steps, ["class light", "remember light", "overlay #fafafa #0a0a0a"]);

  // The mode is already there when the plugin starts.
  const late = setup({ mode: "dark", system: "light", current: "light" });
  assert.deepEqual(late.steps, ["class dark", "remember dark", "overlay #171717 #fafafa"]);
});

test("the system only matters while the mode follows it", () => {
  const { mode, systemTheme, steps, stop } = setup({ mode: "system", system: "light", current: "light" });
  systemTheme.set("dark");
  assert.deepEqual(steps, ["class dark", "remember dark", "overlay #171717 #fafafa"]);
  steps.length = 0;
  mode.set("dark");
  systemTheme.set("light");
  systemTheme.set("dark");
  assert.deepEqual(steps, []);
  mode.set("light");
  steps.length = 0;
  systemTheme.set("light");
  assert.deepEqual(steps, []);
  // Unloaded: nothing follows any more, and the class stays.
  stop();
  mode.set("dark");
  systemTheme.set("dark");
  assert.deepEqual(steps, []);
});

test("a token that cannot be read: no overlay call, one error, everything else as usual", () => {
  for (const token of ["--sidebar", "--sidebar-foreground"]) {
    const { mode, steps, errors, isDark } = setup({ mode: "light" }, { token });
    mode.set("dark");
    assert.deepEqual(steps, ["class dark", "remember dark"]);
    assert.equal(isDark(), true);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.message, "title bar color unavailable");
    assert.equal(errors[0]?.fields.token, token);
    assert.ok(errors[0]?.fields.error instanceof Error);
  }
});

test("rejected native calls are logged; the class is not put back", async () => {
  const { mode, steps, errors, isDark } = setup({ mode: "light" }, { remember: true, overlay: true });
  mode.set("dark");
  await settle();
  assert.deepEqual(steps, ["class dark", "remember dark", "overlay #171717 #fafafa"]);
  assert.equal(isDark(), true);
  assert.deepEqual(
    errors.map((entry) => entry.message),
    ["theme remember failed", "title bar overlay failed"],
  );
  assert.ok(errors.every((entry) => entry.fields.error instanceof Error));
});

// Custom fonts

test("sanitizeFontName accepts clean Latin/CJK family names and rejects CSS-breaking input", () => {
  assert.equal(sanitizeFontName("  Noto Serif SC  "), "Noto Serif SC");
  assert.equal(sanitizeFontName("微软雅黑"), "微软雅黑");
  assert.equal(sanitizeFontName("Maple Mono Normal NF CN"), "Maple Mono Normal NF CN");
  assert.equal(sanitizeFontName(""), "");
  assert.equal(sanitizeFontName("   "), "");
  assert.equal(sanitizeFontName(undefined), "");
  assert.equal(sanitizeFontName('Bad"; body { color: red }'), "");
  assert.equal(sanitizeFontName("Bad'Quote"), "");
  assert.equal(sanitizeFontName("url(evil)"), "");
  assert.equal(sanitizeFontName("Line\nBreak"), "");
  assert.equal(sanitizeFontName("A".repeat(129)), "");
});

test("buildFontConfig handles default, single-slot, dual-slot native, and CJK-overlap isolation", () => {
  // All defaults -> no overrides.
  assert.deepEqual(buildFontConfig({}), { sansStack: null, monoStack: null, fontFaceCss: "" });

  // Chinese only -> keeps Geist Variable for Latin, uses custom CJK for Chinese & code CJK fallback.
  const cjkOnly = buildFontConfig({ cjk: "Noto Serif SC" });
  assert.ok(cjkOnly.sansStack?.startsWith('"Geist Variable", "Noto Serif SC",'));
  assert.ok(cjkOnly.monoStack?.startsWith('"Geist Mono Variable", "Noto Serif SC",'));
  assert.equal(cjkOnly.fontFaceCss, "");

  // Non-CJK Latin + CJK -> native DirectWrite stack with zero @font-face rules.
  const dualNative = buildFontConfig({ cjk: "Noto Serif SC", latin: "Inter", latinHasCjk: false });
  assert.ok(dualNative.sansStack?.startsWith('"Inter", "Noto Serif SC",'));
  assert.equal(dualNative.fontFaceCss, "");

  // CJK-capable Latin + distinct CJK -> isolates CJK unicode-range ahead of Latin.
  const dualOverlap = buildFontConfig({ cjk: "楷体", latin: "MiSans", latinHasCjk: true });
  assert.ok(dualOverlap.sansStack?.startsWith(`"${CJK_OVERRIDE_FAMILY}", "MiSans", "楷体",`));
  assert.ok(dualOverlap.fontFaceCss.includes('local("楷体")'));
  assert.ok(dualOverlap.fontFaceCss.includes("unicode-range:"));

  // Custom monospace + custom CJK -> mono leads, CJK follows as fallback.
  const monoAndCjk = buildFontConfig({ cjk: "MiSans", mono: "JetBrains Mono" });
  assert.ok(monoAndCjk.monoStack?.startsWith('"JetBrains Mono", "MiSans",'));
});

test("groupFontsForSlot prioritizes category matches and filters case-insensitively", () => {
  const sample: SystemFont[] = [
    { name: "Arial", monospace: false, cjk: false },
    { name: "Consolas", monospace: true, cjk: false },
    { name: "Maple Mono NF CN", monospace: true, cjk: true },
    { name: "Noto Serif SC", monospace: false, cjk: true },
  ];

  assert.deepEqual(
    groupFontsForSlot(sample, "cjk", "").recommended.map((f) => f.name),
    ["Maple Mono NF CN", "Noto Serif SC"],
  );
  assert.deepEqual(
    groupFontsForSlot(sample, "latin", "").recommended.map((f) => f.name),
    ["Arial"],
  );
  assert.deepEqual(
    groupFontsForSlot(sample, "mono", "").recommended.map((f) => f.name),
    ["Consolas", "Maple Mono NF CN"],
  );
  assert.deepEqual(
    groupFontsForSlot(sample, "cjk", "noto").recommended.map((f) => f.name),
    ["Noto Serif SC"],
  );
  assert.deepEqual(groupFontsForSlot(sample, "cjk", "noto").others, []);
});

test("createFontModel updates CSS variables lazily, isolates overlapping CJK Latin fonts, and cleans up on dispose", async () => {
  const cjk = createStore<string | undefined>(undefined);
  const latin = createStore<string | undefined>(undefined);
  const mono = createStore<string | undefined>(undefined);
  const vars = new Map<string, string | null>();
  let css = "";
  let listCalls = 0;

  const stop = createFontModel({
    cjk,
    latin,
    mono,
    listFonts: async () => {
      listCalls += 1;
      return [
        { name: "MiSans", monospace: false, cjk: true },
        { name: "楷体", monospace: false, cjk: true },
      ];
    },
    setVar: (name, value) => void vars.set(name, value),
    setFontFaceCss: (next) => {
      css = next;
    },
    logError: () => {},
  });

  // Before settings arrive, nothing is touched and OS fonts are not queried.
  assert.equal(vars.size, 0);
  assert.equal(listCalls, 0);

  // Settings arrive with defaults -> still zero OS font lookup.
  cjk.set("");
  latin.set("");
  mono.set("");
  assert.equal(vars.get(FONT_CSS_VARS.sans), null);
  assert.equal(vars.get(FONT_CSS_VARS.mono), null);
  assert.equal(listCalls, 0);

  // Set CJK-capable Latin + distinct CJK -> triggers one OS font lookup and applies @font-face isolation.
  cjk.set("楷体");
  latin.set("MiSans");
  await settle();
  assert.equal(listCalls, 1);
  assert.ok(vars.get(FONT_CSS_VARS.sans)?.startsWith(`"${CJK_OVERRIDE_FAMILY}", "MiSans", "楷体",`));
  assert.ok(css.includes('local("楷体")'));

  // Dispose clears both variables and style element.
  stop();
  assert.equal(vars.get(FONT_CSS_VARS.sans), null);
  assert.equal(vars.get(FONT_CSS_VARS.mono), null);
  assert.equal(css, "");
});

test("createThemeModel switches base color palettes and refreshes title bar overlay without rewriting dark class", () => {
  const mode = createStore<ThemeMode | undefined>("light");
  const baseColor = createStore<"neutral" | "stone" | "mauve" | undefined>("neutral");
  const systemTheme = createStore<ResolvedTheme>("light");
  const steps: string[] = [];
  let appliedPalette = "neutral";
  const stop = createThemeModel({
    mode,
    baseColor,
    systemTheme,
    current: "light",
    currentBaseColor: "neutral",
    setDark: (dark) => void steps.push(`dark:${String(dark)}`),
    setBaseColor: (next) => {
      appliedPalette = next;
      steps.push(`palette:${next}`);
    },
    readToken: (name) => (name === "--sidebar" ? (appliedPalette === "mauve" ? "#f9f8fa" : "#fafafa") : "#0a0a0a"),
    remember: async (resolved) => void steps.push(`remember:${resolved}`),
    rememberBaseColor: async (resolved, color) => void steps.push(`rememberBase:${resolved}:${color}`),
    setTitleBarOverlay: async ({ color }) => void steps.push(`overlay:${color}`),
    logError: () => assert.fail("unexpected error"),
  });

  assert.deepEqual(steps, []);
  baseColor.set("mauve");
  assert.deepEqual(steps, ["palette:mauve", "rememberBase:light:mauve", "overlay:#f9f8fa"]);
  steps.length = 0;
  baseColor.set("mauve");
  assert.deepEqual(steps, []);
  // Reverting from `mauve` back to `neutral` clears the palette and restores default titlebar overlay.
  baseColor.set("neutral");
  assert.deepEqual(steps, ["palette:neutral", "rememberBase:light:neutral", "overlay:#fafafa"]);
  stop();
});
