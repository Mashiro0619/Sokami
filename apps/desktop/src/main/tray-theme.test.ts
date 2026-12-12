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
  const packagedWin = resolveTrayIconPaths(true, join("app", "resources"), join("app", "out", "main"), "win32");
  assert.equal(resolveTrayIconPath(packagedWin, "dark"), join("app", "resources", "tray-on-dark.ico"));
  assert.equal(resolveTrayIconPath(packagedWin, "light"), join("app", "resources", "tray-on-light.ico"));

  const devWin = resolveTrayIconPaths(false, "unused", join("repo", "apps", "desktop", "out", "main"), "win32");
  assert.equal(resolveTrayIconPath(devWin, "dark"), join("repo", "apps", "desktop", "build", "tray-on-dark.ico"));
  assert.equal(resolveTrayIconPath(devWin, "light"), join("repo", "apps", "desktop", "build", "tray-on-light.ico"));

  for (const platform of ["darwin", "linux"] as const) {
    const packagedPosix = resolveTrayIconPaths(true, join("app", "resources"), join("app", "out", "main"), platform);
    assert.equal(resolveTrayIconPath(packagedPosix, "dark"), join("app", "resources", "tray-on-dark.png"));
    assert.equal(resolveTrayIconPath(packagedPosix, "light"), join("app", "resources", "tray-on-light.png"));
  }
});

test("readWindowsTaskbarTheme returns a valid TrayTheme without throwing", () => {
  const theme = readWindowsTaskbarTheme(true);
  assert.ok(theme === "dark" || theme === "light");
});

test("committed desktop app and tray ICO and PNG files exist with expected dimensions", () => {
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

  const expectedPngs: readonly [string, number][] = [
    ["icon.png", 512],
    ["tray-on-dark.png", 32],
    ["tray-on-light.png", 32],
  ];
  const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  for (const [name, size] of expectedPngs) {
    const filePath = resolve(buildDir, name);
    assert.ok(existsSync(filePath), `missing ${name}`);
    const buf = readFileSync(filePath);
    assert.ok(buf.byteLength >= 33 && buf.subarray(0, 8).equals(pngSig), `${name} PNG signature`);
    assert.equal(buf.readUInt32BE(16), size, `${name} width`);
    assert.equal(buf.readUInt32BE(20), size, `${name} height`);
  }
});
