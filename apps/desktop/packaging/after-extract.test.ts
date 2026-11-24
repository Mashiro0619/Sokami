// The afterExtract hook removes the default app and the version file, and nothing else.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import afterExtract from "./after-extract.ts";

// Electron's Node reads a path with an `.asar` segment as an archive, so writing the stand-in file fails there with
// "Invalid package". The hook runs on the development Node; this switch lets its tests run on Electron's as well.
Reflect.set(process, "noAsar", true);

test("afterExtract removes the default app and the version file, keeps the rest, and can run again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-after-extract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "resources"));
  for (const file of ["electron.exe", "version", "resources/default_app.asar", "resources/elevate.exe"]) {
    writeFileSync(join(dir, file), "x");
  }

  await afterExtract({ appOutDir: dir, electronPlatformName: "win32" });
  assert.deepEqual(readdirSync(dir).sort(), ["electron.exe", "resources"]);
  assert.deepEqual(readdirSync(join(dir, "resources")), ["elevate.exe"]);

  // Nothing left to remove is not a failure: the hook states what the product must not contain.
  await afterExtract({ appOutDir: dir, electronPlatformName: "win32" });
  assert.deepEqual(readdirSync(join(dir, "resources")), ["elevate.exe"]);
});

test("afterExtract refuses a platform whose layout it does not handle", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-after-extract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "resources"));
  writeFileSync(join(dir, "resources", "default_app.asar"), "x");

  await assert.rejects(
    afterExtract({ appOutDir: dir, electronPlatformName: "darwin" }),
    /handles win32 only, not darwin/,
  );
  assert.deepEqual(readdirSync(join(dir, "resources")), ["default_app.asar"]);
});
