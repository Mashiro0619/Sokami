// Opens the one SQLite connection of the Host and prepares it: WAL, foreign keys, automatic pre-upgrade
// `VACUUM INTO` backups (retaining the latest 2 copies), and the migration/meta tables.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isSokamiError, SokamiError } from "@sokami/contracts";

/** How long a statement waits for a lock held by another connection. Only other programs can hold one. */
export const BUSY_TIMEOUT_MS = 1000;

/** The version of the structure `storage` itself owns: the `storage_migration` and `storage_meta` tables. */
export const STORAGE_SCHEMA_VERSION = 1;

/** Number of automatic pre-upgrade database backup files retained in `<dataDir>/backups/`. */
export const MAX_RETAINED_BACKUPS = 2;

/** `code` values of the `SokamiError` thrown by `ctx.storage` and by this plugin's start. */
export const StorageErrorCode = {
  openFailed: "storage.open_failed",
  newerSchema: "storage.newer_schema",
  migrationFailed: "storage.migration_failed",
  backupFailed: "storage.backup_failed",
} as const;
export type StorageErrorCode = (typeof StorageErrorCode)[keyof typeof StorageErrorCode];

const CREATE_MIGRATION_TABLE = `
CREATE TABLE IF NOT EXISTS storage_migration (
  plugin     TEXT    NOT NULL PRIMARY KEY,
  version    INTEGER NOT NULL CHECK (version >= 1),
  applied_at INTEGER NOT NULL
) STRICT;
`;

const CREATE_META_TABLE = `
CREATE TABLE IF NOT EXISTS storage_meta (
  key   TEXT NOT NULL PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
`;

function sanitizeVersionLabel(version: string): string {
  const cleaned = version.trim().replace(/[^A-Za-z0-9._-]+/gu, "_");
  return cleaned.length > 0 ? cleaned.slice(0, 40) : "unknown";
}

function formatBackupTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}-${pad(d.getUTCMilliseconds(), 3)}`;
}

function fsyncFileBestEffort(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r+");
    fsyncSync(fd);
  } catch {
    // Some virtual/network filesystems reject r+ fsync; rename still provides same-volume atomicity.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

/**
 * Creates an atomic online snapshot via parameterized `VACUUM INTO ?` followed by `fsync` and rename to `.db`,
 * pruning older backups beyond `maxRetained` (default 2) on a best-effort basis without ever deleting the new snapshot
 * or any explicitly protected filename. Must be invoked OUTSIDE any open SQLite transaction.
 */
export function createDatabaseBackup(
  db: DatabaseSync,
  dataDirectory: string,
  versionLabel: string,
  now: () => number,
  maxRetained = MAX_RETAINED_BACKUPS,
  protectedNames: ReadonlySet<string> = new Set(),
): string {
  const backupDir = join(dataDirectory, "backups");
  const safeLabel = sanitizeVersionLabel(versionLabel);
  const stamp = formatBackupTimestamp(now());
  const nonce = randomBytes(3).toString("hex");
  const finalName = `sokami-${stamp}-v${safeLabel}-${nonce}.db`;
  const finalPath = join(backupDir, finalName);
  const tmpPath = `${finalPath}.tmp`;
  try {
    mkdirSync(backupDir, { recursive: true });
    if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    db.prepare("VACUUM INTO ?").run(tmpPath);
    fsyncFileBestEffort(tmpPath);
    renameSync(tmpPath, finalPath);
  } catch (error) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort temp file cleanup on failure.
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new SokamiError(StorageErrorCode.backupFailed, `cannot back up database before upgrade: ${reason}`, {
      details: { path: finalPath },
      cause: error,
    });
  }

  // Pruning is strictly best-effort so a transient AV lock never aborts boot after a valid snapshot is on disk.
  const keepSet = new Set(protectedNames);
  keepSet.add(finalName);
  try {
    pruneOldBackups(backupDir, maxRetained, keepSet);
  } catch {
    // Ignore transient directory listing errors; next backup will retry cleanup.
  }
  return finalPath;
}

function pruneOldBackups(backupDir: string, maxRetained: number, protectedNames: ReadonlySet<string>): void {
  const keep = Math.max(1, maxRetained);
  const entries = readdirSync(backupDir);

  // Clean up orphan `.db.tmp` files left behind by interrupted prior VACUUM INTO runs.
  for (const name of entries) {
    if (name.startsWith("sokami-") && name.endsWith(".db.tmp")) {
      try {
        rmSync(join(backupDir, name), { force: true });
      } catch {
        // Ignore locked temp file.
      }
    }
  }

  const files = entries
    .filter((name) => name.startsWith("sokami-") && name.endsWith(".db"))
    .map((name) => {
      const fullPath = join(backupDir, name);
      let mtimeMs = Number.NEGATIVE_INFINITY;
      try {
        mtimeMs = statSync(fullPath).mtimeMs;
      } catch {
        // Treat unreadable/locked files as newest so transient stat failures never evict a fresh snapshot.
        mtimeMs = Number.POSITIVE_INFINITY;
      }
      return { name, fullPath, mtimeMs };
    })
    .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)));

  let kept = 0;
  for (const entry of files) {
    if (protectedNames.has(entry.name) || kept < keep) {
      kept += 1;
      continue;
    }
    try {
      rmSync(entry.fullPath, { force: true });
    } catch {
      // Ignore locked stale backup; will be pruned on next upgrade.
    }
  }
}

export interface OpenDatabaseOptions {
  /** Current Host application version; when changed on an existing DB, triggers an automatic `VACUUM INTO` backup. */
  readonly appVersion?: string;
  /** Optional callback receiving the created backup file path when a version-change backup ran. */
  readonly onBackupCreated?: (backupPath: string) => void;
  /** Optional callback receiving an existing clean pre-upgrade backup reused across crash-loop retries of the same version. */
  readonly onExistingUpgradeBackup?: (backupPath: string) => void;
}

/**
 * Creates the data directory and opens `sokami.db` in it. Throws `storage.open_failed`,
 * `storage.newer_schema`, or `storage.backup_failed`. Never deletes, renames or rebuilds the live file.
 */
export function openDatabase(directory: string, now: () => number, options?: OpenDatabaseOptions): DatabaseSync {
  const path = join(directory, "sokami.db");
  const existedBeforeOpen = existsSync(path);
  let db: DatabaseSync;
  try {
    mkdirSync(directory, { recursive: true });
    db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
  } catch (error) {
    throw openFailed(path, error);
  }
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    const mode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    if (mode !== "wal") throw new Error(`the file system does not support WAL (journal_mode is ${String(mode)})`);
    db.exec(CREATE_MIGRATION_TABLE);
    db.exec(CREATE_META_TABLE);
    const version = db.prepare("SELECT version FROM storage_migration WHERE plugin = 'storage'").get()?.version;
    if (version === undefined) {
      db.prepare("INSERT INTO storage_migration (plugin, version, applied_at) VALUES ('storage', ?, ?)").run(
        STORAGE_SCHEMA_VERSION,
        now(),
      );
    } else if (typeof version === "number" && version > STORAGE_SCHEMA_VERSION) {
      throw new SokamiError(StorageErrorCode.newerSchema, "the database was created by a newer version", {
        details: { plugin: "storage", databaseVersion: version, codeVersion: STORAGE_SCHEMA_VERSION },
      });
    }

    const appVersion = options?.appVersion;
    if (appVersion !== undefined && appVersion.trim() !== "") {
      const upsertMeta = db.prepare(
        "INSERT INTO storage_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      );
      const getMeta = (key: string): string | undefined => {
        const row = db.prepare("SELECT value FROM storage_meta WHERE key = ?").get(key);
        return typeof row?.value === "string" ? row.value : undefined;
      };
      const prevVersion = getMeta("last_app_version");
      const hasLegacyPluginRows =
        prevVersion === undefined &&
        existedBeforeOpen &&
        db.prepare("SELECT 1 FROM storage_migration WHERE plugin <> 'storage' LIMIT 1").get() !== undefined;

      if (existedBeforeOpen && ((prevVersion !== undefined && prevVersion !== appVersion) || hasLegacyPluginRows)) {
        const label = prevVersion ?? "legacy";
        const backupPath = createDatabaseBackup(db, directory, label, now);
        upsertMeta.run("upgrade_backup_version", appVersion);
        upsertMeta.run("upgrade_backup_file", basename(backupPath));
        options?.onBackupCreated?.(backupPath);
      } else if (prevVersion === appVersion) {
        const recordedVer = getMeta("upgrade_backup_version");
        const recordedFile = getMeta("upgrade_backup_file");
        if (recordedVer === appVersion && recordedFile !== undefined && recordedFile !== "") {
          const candidate = join(directory, "backups", basename(recordedFile));
          if (existsSync(candidate)) {
            options?.onExistingUpgradeBackup?.(candidate);
          }
        }
      }
      if (prevVersion !== appVersion) {
        upsertMeta.run("last_app_version", appVersion);
      }
    }
  } catch (error) {
    // No checkpoint: the file is left as it was found.
    db.close();
    if (isSokamiError(error)) throw error;
    throw openFailed(path, error);
  }
  return db;
}

function openFailed(path: string, cause: unknown): SokamiError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new SokamiError(StorageErrorCode.openFailed, `cannot open the database: ${reason}`, {
    details: { path },
    cause,
  });
}
