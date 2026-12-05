import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { isSokamiError } from "@sokami/contracts";
import { createDatabaseBackup, openDatabase, StorageErrorCode } from "./database.ts";
import { StorageService } from "./service.ts";

const TEST_ROOT = "F:\\work\\sokami\\tmp\\storage-backup-test";

function freshDir(name: string): string {
  const dir = join(TEST_ROOT, `${name}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const cleanupDirs: string[] = [];
afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("@sokami/host-storage automatic VACUUM INTO backup", () => {
  it("skips backup on brand-new database and creates atomic backup when appVersion changes (retaining latest 2)", () => {
    const dir = freshDir("version");
    cleanupDirs.push(dir);
    let clock = 1_700_000_000_000;
    const backupDir = join(dir, "backups");

    // 1. Brand-new DB at v0.1.0 -> no backup created.
    const db1 = openDatabase(dir, () => clock, { appVersion: "0.1.0" });
    db1.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, val TEXT) STRICT;");
    db1.prepare("INSERT INTO sample (id, val) VALUES (1, 'hello')").run();
    db1.close();
    assert.equal(existsSync(backupDir), false);

    // 2. Re-open with same v0.1.0 -> still no backup.
    const dbSame = openDatabase(dir, () => clock, { appVersion: "0.1.0" });
    dbSame.close();
    assert.equal(existsSync(backupDir), false);

    // 3. Upgrade 0.1.0 -> 0.2.0 -> 0.3.0 -> 0.4.0 creates backups and retains only the latest 2!
    const created: string[] = [];
    for (const nextVer of ["0.2.0", "0.3.0", "0.4.0"]) {
      clock += 60_000;
      const db = openDatabase(dir, () => clock, {
        appVersion: nextVer,
        onBackupCreated: (p) => {
          created.push(p);
          const t = new Date(clock);
          utimesSync(p, t, t);
        },
      });
      db.close();
    }
    assert.equal(created.length, 3);
    const retained = readdirSync(backupDir).filter((f) => f.endsWith(".db"));
    assert.equal(retained.length, 2);
    assert.equal(
      readdirSync(backupDir).some((f) => f.endsWith(".tmp")),
      false,
    );

    // Latest backup is a valid standalone SQLite database holding the pre-upgrade data.
    const latestFile = join(backupDir, retained[retained.length - 1] ?? "");
    const verify = new DatabaseSync(latestFile, { readOnly: true });
    const row = verify.prepare("SELECT val FROM sample WHERE id = 1").get();
    verify.close();
    assert.equal(row?.val, "hello");
  });

  it("creates one backup before advancing an existing plugin schema migration and attaches backupPath on failure", () => {
    const dir = freshDir("migrate");
    cleanupDirs.push(dir);
    const clock = 1_700_000_100_000;
    const db = openDatabase(dir, () => clock, { appVersion: "0.1.0" });
    const ctx = new Context();
    const svc = new StorageService(ctx, db, () => clock, { dataDirectory: dir, appVersion: "0.1.0" });

    // Initial v1 migration (existing === 0) does NOT trigger a backup.
    svc.migrate("demo", [{ version: 1, sql: "CREATE TABLE demo_items (id INTEGER PRIMARY KEY) STRICT;" }]);
    assert.equal(svc.lastBackupPath(), null);

    // Advancing v1 -> v2 (existing > 0) creates one backup before entering transaction; failing SQL keeps backup & reports path.
    let caught: unknown;
    try {
      svc.migrate("demo", [
        { version: 1, sql: "CREATE TABLE demo_items (id INTEGER PRIMARY KEY) STRICT;" },
        { version: 2, sql: "THIS IS INVALID SQL;" },
      ]);
    } catch (err) {
      caught = err;
    }
    db.close();
    assert.ok(isSokamiError(caught) && caught.code === StorageErrorCode.migrationFailed);
    const backupPath = svc.lastBackupPath();
    assert.ok(backupPath !== null && existsSync(backupPath));
    assert.equal(caught.details?.backupPath, backupPath);
  });

  it("throws storage.backup_failed cleanly when backup directory cannot be created", () => {
    const dir = freshDir("fail");
    cleanupDirs.push(dir);
    const db = openDatabase(dir, () => 1_700_000_000_000);
    // Place a regular file where `<dataDir>/backups` directory must be created.
    writeFileSync(join(dir, "backups"), "not-a-directory", "utf8");
    assert.throws(
      () => createDatabaseBackup(db, dir, "0.1.0", () => 1_700_000_000_000),
      (err: unknown) => isSokamiError(err) && err.code === StorageErrorCode.backupFailed,
    );
    db.close();
  });
});
