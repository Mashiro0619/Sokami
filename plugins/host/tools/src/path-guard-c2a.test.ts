import assert from "node:assert/strict";
import test from "node:test";
import { validateAndResolvePath } from "./path-guard.ts";

test("F-P2-12: validateAndResolvePath blocks VMware MUP \\\\.host\\, NT \\??\\, and triple-slash \\\\\\ bypasses", () => {
  const baseDir = "D:\\workspace";
  for (const bad of ["\\\\.host\\Shared Folders\\secret.txt", "//.host/Shared Folders/secret.txt"]) {
    const res = validateAndResolvePath(bad, baseDir, { platform: "win32", allowUnc: false });
    assert.equal(res.ok, false, `Expected UNC block for ${bad}`);
    if (!res.ok) assert.equal(res.reason, "unc_not_allowed");
  }

  for (const bad of ["\\??\\C:\\Windows\\win.ini", "/??/C:/Windows/win.ini"]) {
    const res = validateAndResolvePath(bad, baseDir, { platform: "win32", allowUnc: false });
    assert.equal(res.ok, false, `Expected device_path block for ${bad}`);
    if (!res.ok) assert.equal(res.reason, "device_path");
  }

  for (const bad of ["\\\\\\foo\\bar", "///foo/bar"]) {
    const res = validateAndResolvePath(bad, baseDir, { platform: "win32", allowUnc: false });
    assert.equal(res.ok, false, `Expected drive_relative block for ${bad}`);
    if (!res.ok) assert.equal(res.reason, "drive_relative");
  }
});
