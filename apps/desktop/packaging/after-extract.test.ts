// The afterExtract hook removes the default app and the version file, and nothing else.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import afterExtract, { DEFAULT_ELECTRON_DIST } from "./after-extract.ts";
import afterPack from "./after-pack.ts";

// Electron's Node reads a path with an `.asar` segment as an archive, so writing the stand-in file fails there with
// "Invalid package". The hook runs on the development Node; this switch lets its tests run on Electron's as well.
Reflect.set(process, "noAsar", true);

test("afterExtract cleans win32 and linux layouts, keeps the rest, and is idempotent", async (t) => {
  for (const platform of ["win32", "linux"] as const) {
    const dir = mkdtempSync(join(tmpdir(), `sokami-after-extract-${platform}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "resources"));
    const bin = platform === "win32" ? "electron.exe" : "electron";
    for (const file of [bin, "version", "resources/default_app.asar", "resources/elevate.exe"]) {
      writeFileSync(join(dir, file), "x");
    }

    await afterExtract({ appOutDir: dir, electronPlatformName: platform });
    assert.deepEqual(readdirSync(dir).sort(), [bin, "resources"]);
    assert.deepEqual(readdirSync(join(dir, "resources")), ["elevate.exe"]);

    // Idempotent second run.
    await afterExtract({ appOutDir: dir, electronPlatformName: platform });
    assert.deepEqual(readdirSync(join(dir, "resources")), ["elevate.exe"]);
  }
});

test("afterExtract cleans macOS .app bundle Contents/Resources/default_app.asar, version, and copies Electron/Chromium licenses", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-after-extract-darwin-"));
  const distDir = mkdtempSync(join(tmpdir(), "sokami-electron-dist-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(distDir, { recursive: true, force: true });
  });
  const bundleRes = join(dir, "Electron.app", "Contents", "Resources");
  mkdirSync(bundleRes, { recursive: true });
  writeFileSync(join(dir, "version"), "45.6.1");
  writeFileSync(join(bundleRes, "default_app.asar"), "x");
  writeFileSync(join(bundleRes, "electron.icns"), "y");
  writeFileSync(join(distDir, "LICENSE"), "MIT Electron");
  writeFileSync(join(distDir, "LICENSES.chromium.html"), "<html>Chromium</html>");

  await afterExtract({ appOutDir: dir, electronPlatformName: "darwin" }, { electronDistDir: distDir });
  assert.deepEqual(readdirSync(dir), ["Electron.app"]);
  assert.deepEqual(readdirSync(bundleRes).sort(), ["LICENSE.electron.txt", "LICENSES.chromium.html", "electron.icns"]);
  assert.equal(readFileSync(join(bundleRes, "LICENSE.electron.txt"), "utf8"), "MIT Electron");
  assert.equal(readFileSync(join(bundleRes, "LICENSES.chromium.html"), "utf8"), "<html>Chromium</html>");

  // Idempotent second run.
  await afterExtract({ appOutDir: dir, electronPlatformName: "darwin" }, { electronDistDir: distDir });
  assert.deepEqual(readdirSync(bundleRes).sort(), ["LICENSE.electron.txt", "LICENSES.chromium.html", "electron.icns"]);

  // Default Electron dist points inside the repository root (not one level above it), and missing license files fail closed.
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  assert.equal(DEFAULT_ELECTRON_DIST, join(repoRoot, "node_modules", "electron", "dist"));
  const emptyDist = mkdtempSync(join(tmpdir(), "sokami-electron-empty-dist-"));
  t.after(() => rmSync(emptyDist, { recursive: true, force: true }));
  await assert.rejects(
    afterExtract({ appOutDir: dir, electronPlatformName: "darwin" }, { electronDistDir: emptyDist }),
    /expected Electron license file/,
  );
});

test("afterPack marks macOS unpacked node-pty spawn-helper binaries executable and is a no-op on other platforms", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-after-pack-darwin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const armHelper = join(
    dir,
    "Sokami.app",
    "Contents",
    "Resources",
    "app.asar.unpacked",
    "node_modules",
    "node-pty",
    "prebuilds",
    "darwin-arm64",
    "spawn-helper",
  );
  mkdirSync(join(armHelper, ".."), { recursive: true });
  writeFileSync(armHelper, "bin", { mode: 0o644 });

  await afterPack({ appOutDir: dir, electronPlatformName: "win32" });
  await afterPack({ appOutDir: dir, electronPlatformName: "darwin" });
  if (process.platform !== "win32") {
    assert.equal(statSync(armHelper).mode & 0o777, 0o755);
  }
});

test("afterExtract refuses a platform whose layout it does not handle", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-after-extract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "resources"));
  writeFileSync(join(dir, "resources", "default_app.asar"), "x");

  await assert.rejects(
    afterExtract({ appOutDir: dir, electronPlatformName: "freebsd" }),
    /handles win32, darwin, and linux only, not freebsd/,
  );
  assert.deepEqual(readdirSync(join(dir, "resources")), ["default_app.asar"]);
});
