import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildElectronBuilderArgs,
  cleanPackagingEnv,
  defaultArchForTarget,
  electronBinaryPath,
  parsePackageArgs,
} from "./package.ts";

test("parsePackageArgs selects target and host-aligned single arch for electronDist compatibility", () => {
  assert.deepEqual(parsePackageArgs([], "arm64"), { target: "win", arch: "x64" });
  assert.deepEqual(parsePackageArgs(["--target", "mac"], "arm64"), { target: "mac", arch: "arm64" });
  assert.deepEqual(parsePackageArgs(["--target=mac"], "x64"), { target: "mac", arch: "x64" });
  assert.deepEqual(parsePackageArgs(["--target", "linux", "--arch", "arm64"], "x64"), {
    target: "linux",
    arch: "arm64",
  });
  assert.deepEqual(parsePackageArgs(["--linux"], "x64"), { target: "linux", arch: "x64" });
  assert.equal(defaultArchForTarget("mac", "arm64"), "arm64");
  assert.equal(defaultArchForTarget("linux", "x64"), "x64");
  assert.throws(() => parsePackageArgs(["--target", "freebsd"]), /Unsupported --target/);
  assert.throws(() => parsePackageArgs(["--arch", "ia32"]), /Unsupported --arch/);
  assert.throws(() => parsePackageArgs(["--target", "win", "--arch", "arm64"]), /Windows x64/);
  assert.throws(() => parsePackageArgs(["--unknown"]), /Unknown packaging argument/);
});

test("electronBinaryPath and buildElectronBuilderArgs cover win, mac, and linux layouts", () => {
  const root = join("repo");
  assert.equal(electronBinaryPath(root, "win"), join("repo", "node_modules", "electron", "dist", "electron.exe"));
  assert.equal(
    electronBinaryPath(root, "mac"),
    join("repo", "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron"),
  );
  assert.equal(electronBinaryPath(root, "linux"), join("repo", "node_modules", "electron", "dist", "electron"));

  assert.deepEqual(buildElectronBuilderArgs("win", "x64"), [
    "--win",
    "nsis",
    "portable",
    "zip",
    "--x64",
    "--publish",
    "never",
  ]);
  assert.deepEqual(buildElectronBuilderArgs("mac", "arm64"), ["--mac", "dmg", "zip", "--arm64", "--publish", "never"]);
  assert.deepEqual(buildElectronBuilderArgs("linux", "x64"), [
    "--linux",
    "AppImage",
    "deb",
    "--x64",
    "--publish",
    "never",
  ]);
});

test("cleanPackagingEnv strips pnpm, Electron run-as-node, and blank signing env vars while preserving real values", () => {
  const cleaned = cleanPackagingEnv({
    PATH: "/usr/bin",
    ELECTRON_RUN_AS_NODE: "1",
    npm_execpath: "/pnpm.cjs",
    npm_config_user_agent: "pnpm/12",
    CSC_LINK: "",
    CSC_KEY_PASSWORD: "   ",
    WIN_CSC_LINK: "base64-cert-data",
  });
  assert.equal(cleaned.PATH, "/usr/bin");
  assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(cleaned.npm_execpath, undefined);
  assert.equal(cleaned.npm_config_user_agent, undefined);
  assert.equal(cleaned.CSC_LINK, undefined);
  assert.equal(cleaned.CSC_KEY_PASSWORD, undefined);
  assert.equal(cleaned.WIN_CSC_LINK, "base64-cert-data");
});
