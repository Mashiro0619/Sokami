import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildElectronBuilderArgs,
  cleanBuildEnv,
  cleanPackagingEnv,
  defaultArchForTarget,
  electronBinaryPath,
  hashArtifact,
  parsePackageArgs,
  signingBuilderEnv,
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

test("signingBuilderEnv strips pnpm, Electron run-as-node, Ed25519 private key, and blank signing env vars while preserving real signing values", () => {
  const cleaned = signingBuilderEnv({
    PATH: "/usr/bin",
    ELECTRON_RUN_AS_NODE: "1",
    npm_execpath: "/pnpm.cjs",
    npm_config_user_agent: "pnpm/12",
    SOKAMI_UPDATE_ED25519_PRIVATE_KEY: "secret-ed25519",
    CSC_LINK: "",
    CSC_KEY_PASSWORD: "   ",
    CSC_INSTALLER_LINK: "",
    CSC_INSTALLER_KEY_PASSWORD: " ",
    WIN_CSC_LINK: "base64-cert-data",
    WIN_CSC_KEY_PASSWORD: "",
  });
  assert.equal(cleaned.PATH, "/usr/bin");
  assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(cleaned.npm_execpath, undefined);
  assert.equal(cleaned.npm_config_user_agent, undefined);
  assert.equal(cleaned.SOKAMI_UPDATE_ED25519_PRIVATE_KEY, undefined);
  assert.equal(cleaned.CSC_LINK, undefined);
  assert.equal(cleaned.CSC_KEY_PASSWORD, undefined);
  assert.equal(cleaned.CSC_INSTALLER_LINK, undefined);
  assert.equal(cleaned.CSC_INSTALLER_KEY_PASSWORD, undefined);
  assert.equal(cleaned.WIN_CSC_KEY_PASSWORD, undefined);
  assert.equal(cleaned.WIN_CSC_LINK, "base64-cert-data");
  assert.equal(cleanPackagingEnv, signingBuilderEnv);
});

test("cleanBuildEnv strips all code-signing secrets while preserving public SOKAMI_UPDATE_* build-time defines (F-P1-85)", () => {
  const buildEnv = cleanBuildEnv({
    PATH: "/usr/bin",
    ELECTRON_RUN_AS_NODE: "1",
    SOKAMI_UPDATE_FEED_URL: "https://updates.example.com/latest.yml",
    SOKAMI_RELEASE_PAGE_URL: "https://github.com/Mashiro0619/Sokami/releases",
    SOKAMI_UPDATE_PUBLIC_KEY: "MCowBQYDK2VwAyEAexamplePublicKey",
    SOKAMI_UPDATE_REQUIRE_AUTHENTICODE: "1",
    SOKAMI_UPDATE_PUBLISHER_THUMBPRINTS: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    SOKAMI_UPDATE_ED25519_PRIVATE_KEY: "secret-ed25519",
    CSC_LINK: "base64-mac-cert",
    CSC_KEY_PASSWORD: "mac-password",
    CSC_INSTALLER_LINK: "base64-installer-cert",
    CSC_INSTALLER_KEY_PASSWORD: "installer-password",
    WIN_CSC_LINK: "base64-win-cert",
    WIN_CSC_KEY_PASSWORD: "win-password",
    CSC_NAME: "Developer ID",
    APPLE_API_KEY: "apple-key-content",
  });
  // All 5 public updater/release vars required by `electron.vite.config.ts` MUST stay intact.
  assert.equal(buildEnv.SOKAMI_UPDATE_FEED_URL, "https://updates.example.com/latest.yml");
  assert.equal(buildEnv.SOKAMI_RELEASE_PAGE_URL, "https://github.com/Mashiro0619/Sokami/releases");
  assert.equal(buildEnv.SOKAMI_UPDATE_PUBLIC_KEY, "MCowBQYDK2VwAyEAexamplePublicKey");
  assert.equal(buildEnv.SOKAMI_UPDATE_REQUIRE_AUTHENTICODE, "1");
  assert.equal(
    buildEnv.SOKAMI_UPDATE_PUBLISHER_THUMBPRINTS,
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  );
  // All signing secrets MUST be stripped from build/probe children.
  for (const secretKey of [
    "SOKAMI_UPDATE_ED25519_PRIVATE_KEY",
    "CSC_LINK",
    "CSC_KEY_PASSWORD",
    "CSC_INSTALLER_LINK",
    "CSC_INSTALLER_KEY_PASSWORD",
    "WIN_CSC_LINK",
    "WIN_CSC_KEY_PASSWORD",
    "CSC_NAME",
    "APPLE_API_KEY",
  ]) {
    assert.equal(buildEnv[secretKey], undefined, `${secretKey} must be stripped from buildEnv`);
  }
});

test("GitHub Actions workflows pin every external action to a 40-char commit SHA and disable checkout credentials (F-P1-84)", () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  let totalUses = 0;
  for (const wf of ["ci.yml", "release.yml"]) {
    const text = readFileSync(join(repoRoot, ".github", "workflows", wf), "utf8");
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i]?.match(/^\s*uses:\s*([^\s#]+)/);
      if (!m) continue;
      totalUses += 1;
      const spec = m[1] ?? "";
      assert.match(spec, /^[^@]+@[0-9a-f]{40}$/, `${wf}:${i + 1} must pin action to a 40-char commit SHA: ${spec}`);
      if (spec.startsWith("actions/checkout@")) {
        const windowText = lines.slice(i, i + 4).join("\n");
        assert.match(
          windowText,
          /persist-credentials:\s*false/,
          `${wf}:${i + 1} actions/checkout must set persist-credentials: false`,
        );
      }
    }
  }
  assert.equal(totalUses, 26, "Expected 26 pinned external Action usages across ci.yml and release.yml");
});

test("manifest hashing streams exact bytes and the signing key stays out of build children", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "test.exe");
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 13, 0xfa);
  writeFileSync(path, bytes);
  assert.deepEqual(await hashArtifact(path), {
    size: bytes.length,
    sha512: createHash("sha512").update(bytes).digest("base64"),
  });
  writeFileSync(path, "");
  await assert.rejects(hashArtifact(path), /empty installer/);
  assert.equal(
    cleanBuildEnv({ SOKAMI_UPDATE_ED25519_PRIVATE_KEY: "isolated" }).SOKAMI_UPDATE_ED25519_PRIVATE_KEY,
    undefined,
  );
  assert.equal(
    signingBuilderEnv({ SOKAMI_UPDATE_ED25519_PRIVATE_KEY: "isolated" }).SOKAMI_UPDATE_ED25519_PRIVATE_KEY,
    undefined,
  );
});
