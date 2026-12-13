// Exercise the NSIS guard on synthetic directories only. Never invoke the installer, a registry or user profiles.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import afterPack from "./after-pack.ts";

test("NSIS isolates new, legacy and registered installs and preserves additions and modified files", {
  skip: process.platform !== "win32",
}, async (t) => {
  // The installer inventories opaque files, including the deliberately synthetic app.asar.
  if (process.versions.electron) {
    const runtime = process as NodeJS.Process & { noAsar: boolean };
    const previous = runtime.noAsar;
    runtime.noAsar = true;
    t.after(() => {
      runtime.noAsar = previous;
    });
  }
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "sokami-install-")));
  const target = join(base, "测试 Sokami");
  const payload = join(base, "payload");
  const notice = join(base, "backup.txt");
  const old = process.env.SOKAMI_NSIS_INVENTORY;
  t.after(() => {
    if (old === undefined) delete process.env.SOKAMI_NSIS_INVENTORY;
    else process.env.SOKAMI_NSIS_INVENTORY = old;
    rmSync(base, { recursive: true, force: true });
  });
  for (const root of [payload, target]) mkdirSync(root);
  function populate(root: string) {
    mkdirSync(join(root, "resources"), { recursive: true });
    writeFileSync(join(root, "resources", "app.asar"), "packaged program");
    writeFileSync(join(root, "Sokami.exe"), "application");
    writeFileSync(join(root, "notice.txt"), "shipped");
  }
  populate(payload);
  await afterPack({ appOutDir: payload, electronPlatformName: "win32" });
  const inventory = join(payload, "resources", "sokami-install-files.json");
  assert.equal(process.env.SOKAMI_NSIS_INVENTORY, inventory);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SOKAMI_INSTALL_PREVIOUS: "",
    SOKAMI_INSTALL_UNINSTALL: "",
    SOKAMI_INSTALL_DIGEST: "",
  };
  const guard = (action: string, expected = 0, path = target) => {
    const result = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(import.meta.dirname, "install-files.ps1"),
        "-Action",
        action,
        "-Root",
        `${path}\\.`,
        "-Inventory",
        inventory,
        "-BackupNotice",
        notice,
      ],
      { encoding: "utf8", timeout: 30_000, windowsHide: true, env },
    );
    assert.equal(result.status, expected, [action, result.error, result.stdout, result.stderr].join(" "));
    return result.stdout.trim();
  };
  guard("preflight");
  guard("empty");
  const home = join(base, "profile");
  mkdirSync(home);
  writeFileSync(join(home, ".sokami-owner.json"), "{}");
  guard("preflight", 1, join(home, "plugins", "nested"));
  guard("empty", 1, join(home, "logs", "nested"));
  populate(target);
  const uninstall = join(target, "Uninstall Sokami.exe");
  writeFileSync(uninstall, "uninstaller");
  guard("preflight", 1); // No registration, never overwrite an existing folder.
  env.SOKAMI_INSTALL_PREVIOUS = target;
  env.SOKAMI_INSTALL_UNINSTALL = `"${uninstall}" /currentuser`;
  writeFileSync(join(target, "notice.txt"), "legacy user edit");
  guard("preflight");
  const backup = readFileSync(notice, "utf16le");
  assert.ok(backup.startsWith(join(base, "Sokami-legacy-")));
  assert.equal(readFileSync(join(backup, "notice.txt"), "utf8"), "legacy user edit");
  assert.equal(readFileSync(join(backup, "resources", "app.asar"), "utf8"), "packaged program");
  rmSync(notice);
  const unknown = join(target, "resources", "notes.txt");
  writeFileSync(unknown, "unrelated");
  guard("preflight", 1);
  assert.equal(readFileSync(unknown, "utf8"), "unrelated");
  renameSync(unknown, join(base, "moved-out"));
  const alias = join(base, "alias");
  symlinkSync(target, alias, "junction");
  guard("empty", 1, join(alias, "child"));
  const other = join(base, "outside");
  mkdirSync(other);
  writeFileSync(join(other, "file"), "unrelated");
  const link = join(target, "resources", "link");
  symlinkSync(other, link, "junction");
  guard("preflight", 1);
  unlinkSync(link);
  const installedInventory = join(target, "resources", "sokami-install-files.json");
  writeFileSync(installedInventory, readFileSync(inventory));
  const digest = guard("record");
  assert.match(digest, /^[A-F0-9]{64}$/);
  guard("preflight", 1); // Missing registry digest cannot fall back to legacy rules.
  env.SOKAMI_INSTALL_DIGEST = digest;
  guard("preflight");
  assert.ok(!existsSync(notice)); // No second backup for a verified installation.
  guard("empty", 1);
  const newRoot = join(base, "fresh");
  guard("preflight", 0, newRoot); // Moving a verified install to an empty target.
  writeFileSync(join(target, "notice.txt"), "user edit");
  guard("preflight", 1, newRoot); // Also check the previous installation, not just the new location.
  guard("replace", 1);
  assert.ok(existsSync(uninstall));
  writeFileSync(unknown, "unrelated");
  symlinkSync(other, link, "junction");
  guard("remove", 10);
  assert.equal(readFileSync(join(target, "notice.txt"), "utf8"), "user edit");
  assert.equal(readFileSync(join(backup, "notice.txt"), "utf8"), "legacy user edit");
  assert.equal(readFileSync(unknown, "utf8"), "unrelated");
  assert.equal(readFileSync(join(other, "file"), "utf8"), "unrelated");
  assert.ok(!existsSync(uninstall));
  assert.ok(!existsSync(join(target, "Sokami.exe")));
  // A fresh, unchanged registered tree can be replaced normally.
  populate(newRoot);
  writeFileSync(join(newRoot, "Uninstall Sokami.exe"), "uninstaller");
  writeFileSync(join(newRoot, "resources", "sokami-install-files.json"), readFileSync(inventory));
  env.SOKAMI_INSTALL_DIGEST = guard("record", 0, newRoot);
  guard("replace", 0, newRoot);
  assert.ok(!existsSync(newRoot));
});
