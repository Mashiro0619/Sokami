// Tests for the model of the desktop plugin `theme`: resolving light or dark and what a change does.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "@sokami/store";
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
    light: { "--sidebar": "#f3f3f3", "--sidebar-foreground": "#1a1a1a" },
    dark: { "--sidebar": "#111111", "--sidebar-foreground": "#ededed" },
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
  assert.deepEqual(steps, ["class dark", "remember dark", "overlay #111111 #ededed"]);
  mode.set("dark");
  // Following a dark system is still dark.
  steps.length = 0;
  mode.set("light");
  assert.deepEqual(steps, ["class light", "remember light", "overlay #f3f3f3 #1a1a1a"]);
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
  assert.deepEqual(different.steps, ["class light", "remember light", "overlay #f3f3f3 #1a1a1a"]);

  // The mode is already there when the plugin starts.
  const late = setup({ mode: "dark", system: "light", current: "light" });
  assert.deepEqual(late.steps, ["class dark", "remember dark", "overlay #111111 #ededed"]);
});

test("the system only matters while the mode follows it", () => {
  const { mode, systemTheme, steps, stop } = setup({ mode: "system", system: "light", current: "light" });
  systemTheme.set("dark");
  assert.deepEqual(steps, ["class dark", "remember dark", "overlay #111111 #ededed"]);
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
  assert.deepEqual(steps, ["class dark", "remember dark", "overlay #111111 #ededed"]);
  assert.equal(isDark(), true);
  assert.deepEqual(
    errors.map((entry) => entry.message),
    ["theme remember failed", "title bar overlay failed"],
  );
  assert.ok(errors.every((entry) => entry.fields.error instanceof Error));
});
