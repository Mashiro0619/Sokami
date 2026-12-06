import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { isSokamiError } from "@sokami/contracts";
import {
  commitBootStable,
  createDatabaseBackup,
  openDatabase,
  STALE_BACKUP_TMP_AGE_MS,
  StorageErrorCode,
} from "./database.ts";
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

  it("defers last_app_version until commitBootStable, reuses crash-loop backup, resists downgrade, and only prunes stale .tmp files", () => {
    const dir = freshDir("bootstable");
    cleanupDirs.push(dir);
    let clock = 1_700_000_200_000;
    const backupDir = join(dir, "backups");

    // 1. Fresh DB at 0.2.0.
    const db1 = openDatabase(dir, () => clock, { appVersion: "0.2.0" });
    const ctx1 = new Context();
    const svc1 = new StorageService(ctx1, db1, () => clock, { dataDirectory: dir, appVersion: "0.2.0" });
    svc1.migrate("demo", [{ version: 1, sql: "CREATE TABLE demo_t (id INTEGER PRIMARY KEY) STRICT;" }]);
    db1.close();

    // 2. First boot of 0.3.0 creates one upgrade backup, but leaves last_app_version at 0.2.0 until commitBootStable.
    clock += 60_000;
    let firstBackup: string | null = null;
    const db2 = openDatabase(dir, () => clock, {
      appVersion: "0.3.0",
      onBackupCreated: (p) => {
        firstBackup = p;
      },
    });
    const lastBeforeStable = db2.prepare("SELECT value FROM storage_meta WHERE key = 'last_app_version'").get()?.value;
    assert.equal(lastBeforeStable, "0.2.0");
    assert.ok(firstBackup !== null && existsSync(firstBackup));
    db2.close();

    // 3. Crash-loop retry of 0.3.0 BEFORE commitBootStable reuses existing pre-upgrade backup (no duplicate).
    clock += 10_000;
    let reused: string | null = null;
    let createdOnRetry = false;
    const db3 = openDatabase(dir, () => clock, {
      appVersion: "0.3.0",
      onBackupCreated: () => {
        createdOnRetry = true;
      },
      onExistingUpgradeBackup: (p) => {
        reused = p;
      },
    });
    assert.equal(createdOnRetry, false);
    assert.equal(reused, firstBackup);
    commitBootStable(db3, "0.3.0");
    assert.equal(db3.prepare("SELECT value FROM storage_meta WHERE key = 'last_app_version'").get()?.value, "0.3.0");
    assert.equal(db3.prepare("SELECT value FROM storage_meta WHERE key = 'upgrade_backup_version'").get(), undefined);
    db3.close();

    // 4. Subsequent same-version 0.3.0 restart with new schema migration takes a fresh backup (markers were cleared).
    clock += 60_000;
    let existingAfterStable: string | null = null;
    const db4 = openDatabase(dir, () => clock, {
      appVersion: "0.3.0",
      onExistingUpgradeBackup: (p) => {
        existingAfterStable = p;
      },
    });
    assert.equal(existingAfterStable, null);
    const ctx4 = new Context();
    const svc4 = new StorageService(ctx4, db4, () => clock, { dataDirectory: dir, appVersion: "0.3.0" });
    svc4.migrate("demo", [
      { version: 1, sql: "CREATE TABLE demo_t (id INTEGER PRIMARY KEY) STRICT;" },
      { version: 2, sql: "ALTER TABLE demo_t ADD COLUMN note TEXT;" },
    ]);
    assert.ok(svc4.lastBackupPath() !== null && svc4.lastBackupPath() !== firstBackup);
    db4.close();

    // 5. Accidental downgrade (0.1.0 opening 0.3.0 DB) does NOT overwrite last_app_version or create a backup.
    clock += 60_000;
    let downgradeBackup = false;
    const db5 = openDatabase(dir, () => clock, {
      appVersion: "0.1.0",
      onBackupCreated: () => {
        downgradeBackup = true;
      },
    });
    commitBootStable(db5, "0.1.0");
    assert.equal(downgradeBackup, false);
    assert.equal(db5.prepare("SELECT value FROM storage_meta WHERE key = 'last_app_version'").get()?.value, "0.3.0");

    // 6. Fresh `.db.tmp` (< 1 hour old) survives pruning while stale `.db.tmp` (>= 1 hour old) is removed.
    const freshTmp = join(backupDir, "sokami-fresh.db.tmp");
    const staleTmp = join(backupDir, "sokami-stale.db.tmp");
    writeFileSync(freshTmp, "wip", "utf8");
    writeFileSync(staleTmp, "old", "utf8");
    utimesSync(freshTmp, new Date(clock - 10_000), new Date(clock - 10_000));
    utimesSync(
      staleTmp,
      new Date(clock - STALE_BACKUP_TMP_AGE_MS - 1_000),
      new Date(clock - STALE_BACKUP_TMP_AGE_MS - 1_000),
    );
    createDatabaseBackup(db5, dir, "0.3.0", () => clock);
    assert.equal(existsSync(freshTmp), true);
    assert.equal(existsSync(staleTmp), false);
    db5.close();
  });
});
