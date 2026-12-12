import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { runtimeHash } from "../src/main/data-root.ts";
import { registerHome } from "../src/main/home-ownership.ts";

const HELPER = resolve(import.meta.dirname, "uninst-helper.ps1");
const cleanup: string[] = [];

function freshDir(label: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `sokami-nsis-${label}-`)));
  cleanup.push(dir);
  return dir;
}

function runHelper(action: "resolve" | "delete", extraEnv: Record<string, string>): void {
  execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", HELPER, "-Action", action],
    {
      env: { ...process.env, ...extraEnv },
      stdio: "pipe",
      timeout: 30_000,
    },
  );
}

afterEach(() => {
  for (const dir of cleanup.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("NSIS uninst-helper.ps1 (P0-5 reparse-point-safe delete & validation)", {
  skip: process.platform !== "win32",
}, () => {
  it("removes nested NTFS junctions without deleting target files and preserves sibling runtime Local State", () => {
    const base = freshDir("junction");
    const localAppData = join(base, "local");
    const userProfile = join(base, "profile");
    const customHome = join(base, "sokami-home");
    const externalSecretDir = join(base, "external-target");
    const uninstDir = join(base, "install");
    const outFile = join(base, "out.txt");

    mkdirSync(join(localAppData, "Sokami", "runtime"), { recursive: true });
    mkdirSync(userProfile, { recursive: true });
    mkdirSync(customHome, { recursive: true });
    registerHome(customHome, join(localAppData, "Sokami", "runtime", runtimeHash(customHome)));
    mkdirSync(join(customHome, "data"), { recursive: true });
    mkdirSync(externalSecretDir, { recursive: true });
    mkdirSync(uninstDir, { recursive: true });

    writeFileSync(join(customHome, "data", "regular.txt"), "delete-me", "utf8");
    const secretFile = join(externalSecretDir, "keep-me.txt");
    writeFileSync(secretFile, "must-survive", "utf8");
    symlinkSync(externalSecretDir, join(customHome, "data", "linked-skill"), "junction");

    writeFileSync(join(localAppData, "Sokami", "bootstrap.json"), JSON.stringify({ home: customHome }), "utf8");

    const expectedHash = runtimeHash(customHome, "win32");
    const targetRuntime = join(localAppData, "Sokami", "runtime", expectedHash);
    const siblingRuntime = join(localAppData, "Sokami", "runtime", "0123456789abcdef");
    mkdirSync(targetRuntime, { recursive: true });
    mkdirSync(siblingRuntime, { recursive: true });
    writeFileSync(join(targetRuntime, "Local State"), "target-dpapi", "utf8");
    writeFileSync(join(siblingRuntime, "Local State"), "portable-dpapi", "utf8");

    runHelper("resolve", {
      LOCALAPPDATA: localAppData,
      USERPROFILE: userProfile,
      SOKAMI_UNINST_DIR: uninstDir,
      SOKAMI_OUT_FILE: outFile,
    });
    const [status, resolvedHome, hash] = readFileSync(outFile, "utf16le").split(/\r?\n/u);
    assert.equal(status, "custom");
    assert.equal(resolvedHome?.toLowerCase(), customHome.toLowerCase());
    assert.equal(hash, expectedHash);

    runHelper("delete", {
      LOCALAPPDATA: localAppData,
      USERPROFILE: userProfile,
      SOKAMI_UNINST_DIR: uninstDir,
      SOKAMI_DEL_HOME: resolvedHome ?? "",
      SOKAMI_DEL_HASH: hash ?? "",
    });

    assert.equal(existsSync(customHome), false, "customHome itself should be removed");
    assert.equal(existsSync(secretFile), true, "NTFS junction target file MUST survive untouched");
    assert.equal(readFileSync(secretFile, "utf8"), "must-survive");
    assert.equal(existsSync(targetRuntime), false, "matching runtime dir should be removed");
    assert.equal(existsSync(join(localAppData, "Sokami", "bootstrap.json")), false, "bootstrap.json removed");
    assert.equal(
      readFileSync(join(siblingRuntime, "Local State"), "utf8"),
      "portable-dpapi",
      "sibling portable/zip runtime Local State MUST survive",
    );
  });

  it("requires a matching ownership record and rejects roots that gain unrelated files after selection", () => {
    const base = freshDir("unowned");
    const root = join(base, "selected");
    const local = join(base, "local");
    const hash = runtimeHash(root);
    const runtime = join(local, "Sokami", "runtime", hash);
    mkdirSync(root, { recursive: true });
    mkdirSync(runtime, { recursive: true });
    const boot = join(local, "Sokami", "bootstrap.json");
    writeFileSync(boot, JSON.stringify({ home: root }));
    const env = {
      LOCALAPPDATA: local,
      USERPROFILE: join(base, "profile"),
      SOKAMI_UNINST_DIR: join(base, "install"),
      SOKAMI_DEL_HOME: root,
      SOKAMI_DEL_HASH: hash,
    };
    runHelper("delete", env);
    assert.ok(existsSync(root));
    registerHome(root, runtime);
    writeFileSync(join(root, "personal.md"), "keep");
    runHelper("delete", env);
    assert.equal(readFileSync(join(root, "personal.md"), "utf8"), "keep");
    assert.ok(existsSync(runtime));
    assert.ok(existsSync(boot));
  });
  it("rejects default ~/.sokami when it is a junction, and blocks %LOCALAPPDATA%\\Programs\\ prefix and OneDrive", () => {
    const base = freshDir("reject");
    const localAppData = join(base, "local");
    const userProfile = join(base, "profile");
    const external = join(base, "external");
    const uninstDir = join(base, "install");
    const outFile = join(base, "out.txt");
    const oneDriveDir = join(base, "OneDriveWork");

    mkdirSync(join(localAppData, "Sokami"), { recursive: true });
    mkdirSync(userProfile, { recursive: true });
    mkdirSync(external, { recursive: true });
    mkdirSync(uninstDir, { recursive: true });
    mkdirSync(oneDriveDir, { recursive: true });

    // 1. Default ~/.sokami as NTFS junction (no bootstrap.json).
    symlinkSync(external, join(userProfile, ".sokami"), "junction");
    runHelper("resolve", {
      LOCALAPPDATA: localAppData,
      USERPROFILE: userProfile,
      SOKAMI_UNINST_DIR: uninstDir,
      SOKAMI_OUT_FILE: outFile,
    });
    assert.equal(readFileSync(outFile, "utf16le").split(/\r?\n/u)[0], "invalid");

    // 2. bootstrap.json pointing inside %LOCALAPPDATA%\Programs\<subpath>.
    const underPrograms = join(localAppData, "Programs", "OtherApp");
    mkdirSync(underPrograms, { recursive: true });
    writeFileSync(join(localAppData, "Sokami", "bootstrap.json"), JSON.stringify({ home: underPrograms }), "utf8");
    runHelper("resolve", {
      LOCALAPPDATA: localAppData,
      USERPROFILE: userProfile,
      SOKAMI_UNINST_DIR: uninstDir,
      SOKAMI_OUT_FILE: outFile,
    });
    assert.equal(readFileSync(outFile, "utf16le").split(/\r?\n/u)[0], "invalid");

    // 3. bootstrap.json pointing directly at $env:OneDriveCommercial.
    writeFileSync(join(localAppData, "Sokami", "bootstrap.json"), JSON.stringify({ home: oneDriveDir }), "utf8");
    runHelper("resolve", {
      LOCALAPPDATA: localAppData,
      USERPROFILE: userProfile,
      OneDriveCommercial: oneDriveDir,
      SOKAMI_UNINST_DIR: uninstDir,
      SOKAMI_OUT_FILE: outFile,
    });
    assert.equal(readFileSync(outFile, "utf16le").split(/\r?\n/u)[0], "invalid");

    // 4. Non-string array `{"home": ["..."]}` must NOT coerce to string (P1-16).
    const decoyHome = join(base, "decoy-home");
    mkdirSync(decoyHome, { recursive: true });
    writeFileSync(join(localAppData, "Sokami", "bootstrap.json"), JSON.stringify({ home: [decoyHome] }), "utf8");
    runHelper("resolve", {
      LOCALAPPDATA: localAppData,
      USERPROFILE: userProfile,
      SOKAMI_UNINST_DIR: uninstDir,
      SOKAMI_OUT_FILE: outFile,
    });
    assert.equal(readFileSync(outFile, "utf16le").split(/\r?\n/u)[0], "invalid");

    // 5. %LOCALAPPDATA%\Sokami and its descendants must be rejected so sibling portable DPAPI keys are never wiped.
    writeFileSync(
      join(localAppData, "Sokami", "bootstrap.json"),
      JSON.stringify({ home: join(localAppData, "Sokami") }),
      "utf8",
    );
    runHelper("resolve", {
      LOCALAPPDATA: localAppData,
      USERPROFILE: userProfile,
      SOKAMI_UNINST_DIR: uninstDir,
      SOKAMI_OUT_FILE: outFile,
    });
    assert.equal(readFileSync(outFile, "utf16le").split(/\r?\n/u)[0], "invalid");

    // 6. 8.3 short aliases (e.g. C:\PROGRA~1\foo) and intermediate trailing space/dot segments must be rejected!
    for (const bypassPath of [
      "C:\\PROGRA~1\\SokamiData",
      `${join(localAppData, "Sokami ")}\\sub`,
      `${join(localAppData, "Sokami.")}\\sub`,
    ]) {
      writeFileSync(join(localAppData, "Sokami", "bootstrap.json"), JSON.stringify({ home: bypassPath }), "utf8");
      runHelper("resolve", {
        LOCALAPPDATA: localAppData,
        USERPROFILE: userProfile,
        SOKAMI_UNINST_DIR: uninstDir,
        SOKAMI_OUT_FILE: outFile,
      });
      assert.equal(
        readFileSync(outFile, "utf16le").split(/\r?\n/u)[0],
        "invalid",
        `expected bypass path "${bypassPath}" to be rejected`,
      );
    }
  });

  it("preserves runtime DPAPI directory and bootstrap.json when SOKAMI_DEL_HOME is rejected or hash mismatches", () => {
    const base = freshDir("preserve-dpapi");
    const localAppData = join(base, "local");
    const userProfile = join(base, "profile");
    const external = join(base, "external");
    const uninstDir = join(base, "install");
    const junctionHome = join(base, "home-junction");

    mkdirSync(join(localAppData, "Sokami", "runtime"), { recursive: true });
    mkdirSync(userProfile, { recursive: true });
    mkdirSync(external, { recursive: true });
    mkdirSync(uninstDir, { recursive: true });
    symlinkSync(external, junctionHome, "junction");

    const jHash = runtimeHash(junctionHome, "win32");
    const runtimeDir = join(localAppData, "Sokami", "runtime", jHash);
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(runtimeDir, "Local State"), "keep-dpapi-key", "utf8");
    const bootPath = join(localAppData, "Sokami", "bootstrap.json");
    writeFileSync(bootPath, JSON.stringify({ home: junctionHome }), "utf8");

    runHelper("delete", {
      LOCALAPPDATA: localAppData,
      USERPROFILE: userProfile,
      SOKAMI_UNINST_DIR: uninstDir,
      SOKAMI_DEL_HOME: junctionHome,
      SOKAMI_DEL_HASH: jHash,
    });

    assert.equal(readFileSync(join(runtimeDir, "Local State"), "utf8"), "keep-dpapi-key");
    assert.equal(existsSync(bootPath), true, "bootstrap.json should survive when home removal is rejected");

    // Also ensure a spoofed SOKAMI_DEL_HASH cannot wipe a sibling runtime dir even when home IS valid.
    const validHome = join(base, "valid-home");
    mkdirSync(validHome, { recursive: true });
    const siblingHash = "fedcba9876543210";
    const siblingRuntime = join(localAppData, "Sokami", "runtime", siblingHash);
    mkdirSync(siblingRuntime, { recursive: true });
    writeFileSync(join(siblingRuntime, "Local State"), "sibling-key", "utf8");

    runHelper("delete", {
      LOCALAPPDATA: localAppData,
      USERPROFILE: userProfile,
      SOKAMI_UNINST_DIR: uninstDir,
      SOKAMI_DEL_HOME: validHome,
      SOKAMI_DEL_HASH: siblingHash,
    });

    assert.equal(existsSync(validHome), true);
    assert.equal(readFileSync(join(siblingRuntime, "Local State"), "utf8"), "sibling-key");

    // When bootstrap.json is corrupted (`invalid`), NSIS passes SOKAMI_DEL_BOOTSTRAP_ONLY=1 with empty SOKAMI_DEL_HOME:
    // bootstrap.json must be removed while unrelated sibling runtime directories remain intact.
    const corruptBoot = join(localAppData, "Sokami", "bootstrap.json");
    writeFileSync(corruptBoot, "{corrupt json", "utf8");
    runHelper("delete", {
      LOCALAPPDATA: localAppData,
      USERPROFILE: userProfile,
      SOKAMI_UNINST_DIR: uninstDir,
      SOKAMI_DEL_HOME: "",
      SOKAMI_DEL_HASH: "",
      SOKAMI_DEL_BOOTSTRAP_ONLY: "1",
    });
    assert.equal(
      existsSync(corruptBoot),
      false,
      "corrupt bootstrap.json must be deleted when SOKAMI_DEL_BOOTSTRAP_ONLY=1",
    );
    assert.equal(readFileSync(join(siblingRuntime, "Local State"), "utf8"), "sibling-key");
  });
});
