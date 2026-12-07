import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  parseSystemUsesLightThemeDword,
  readWindowsTaskbarTheme,
  resolveTrayIconPath,
  resolveTrayIconPaths,
} from "./tray-theme.ts";

test("parseSystemUsesLightThemeDword follows explicit Windows DWORD before fallback", () => {
  assert.equal(parseSystemUsesLightThemeDword(0, false), "dark");
  assert.equal(parseSystemUsesLightThemeDword(0, true), "dark");
  assert.equal(parseSystemUsesLightThemeDword(1, true), "light");
  assert.equal(parseSystemUsesLightThemeDword(1, false), "light");
  assert.equal(parseSystemUsesLightThemeDword(undefined, true), "dark");
  assert.equal(parseSystemUsesLightThemeDword(undefined, false), "light");
  assert.equal(parseSystemUsesLightThemeDword(2, true), "dark");
  assert.equal(parseSystemUsesLightThemeDword(2, false), "light");
});

test("resolveTrayIconPaths and resolveTrayIconPath select unambiguous dark/light taskbar variants", () => {
  const packagedPaths = resolveTrayIconPaths(true, join("app", "resources"), join("app", "out", "main"));
  assert.equal(resolveTrayIconPath(packagedPaths, "dark"), join("app", "resources", "tray-on-dark.ico"));
  assert.equal(resolveTrayIconPath(packagedPaths, "light"), join("app", "resources", "tray-on-light.ico"));

  const devPaths = resolveTrayIconPaths(false, "unused", join("repo", "apps", "desktop", "out", "main"));
  assert.equal(resolveTrayIconPath(devPaths, "dark"), join("repo", "apps", "desktop", "build", "tray-on-dark.ico"));
  assert.equal(resolveTrayIconPath(devPaths, "light"), join("repo", "apps", "desktop", "build", "tray-on-light.ico"));
});

test("readWindowsTaskbarTheme returns a valid TrayTheme without throwing", () => {
  const theme = readWindowsTaskbarTheme(true);
  assert.ok(theme === "dark" || theme === "light");
});

test("committed desktop app and tray ICO files exist with multi-resolution headers", () => {
  const buildDir = resolve(import.meta.dirname, "..", "..", "build");
  const expected: readonly [string, readonly number[]][] = [
    ["icon.ico", [16, 24, 32, 48, 64, 128, 256]],
    ["tray-on-dark.ico", [16, 20, 24, 32, 40, 48, 64]],
    ["tray-on-light.ico", [16, 20, 24, 32, 40, 48, 64]],
  ];
  for (const [name, sizes] of expected) {
    const filePath = resolve(buildDir, name);
    assert.ok(existsSync(filePath), `missing ${name}`);
    const buf = readFileSync(filePath);
    assert.equal(buf.readUInt16LE(0), 0, `${name} reserved`);
    assert.equal(buf.readUInt16LE(2), 1, `${name} type`);
    assert.equal(buf.readUInt16LE(4), sizes.length, `${name} frame count`);
    const actualSizes: number[] = [];
    for (let i = 0; i < sizes.length; i++) {
      const entry = 6 + i * 16;
      const w = buf[entry] === 0 ? 256 : (buf[entry] ?? 0);
      const h = buf[entry + 1] === 0 ? 256 : (buf[entry + 1] ?? 0);
      assert.equal(w, h, `${name} frame ${i} square`);
      actualSizes.push(w);
    }
    assert.deepEqual(actualSizes, [...sizes], `${name} frame sizes`);
  }
});
