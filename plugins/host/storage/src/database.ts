// Opens the one SQLite connection of the Host and prepares it: WAL, foreign keys, automatic pre-upgrade
// `VACUUM INTO` backups (retaining the latest 2 copies), and the migration/meta tables.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isSokamiError, SokamiError } from "@sokami/contracts";
import { renameWithRetrySync } from "@sokami/text-io";

/** How long a statement waits for a lock held by another connection. Only other programs can hold one. */
export const BUSY_TIMEOUT_MS = 1000;

/** The version of the structure `storage` itself owns: the `storage_migration` and `storage_meta` tables. */
export const STORAGE_SCHEMA_VERSION = 1;

/** Number of automatic pre-upgrade database backup files retained in `<dataDir>/backups/`. */
export const MAX_RETAINED_BACKUPS = 2;

/** Minimum age before an orphan `.db.tmp` file from an interrupted `VACUUM INTO` is pruned (1 hour). */
export const STALE_BACKUP_TMP_AGE_MS = 60 * 60 * 1000;

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

/** Compares two strict SemVer 2.0.0 strings. Returns `1` if `a > b`, `-1` if `a < b`, `0` if equal, or `null` if invalid. */
export function compareAppSemver(a: string, b: string): -1 | 0 | 1 | null {
  const ma = SEMVER_RE.exec(a.trim());
  const mb = SEMVER_RE.exec(b.trim());
  if (ma === null || mb === null) return null;
  for (let i = 1; i <= 3; i += 1) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (!Number.isSafeInteger(na) || !Number.isSafeInteger(nb)) return null;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  const pa = ma[4] !== undefined && ma[4] !== "" ? ma[4].split(".") : [];
  const pb = mb[4] !== undefined && mb[4] !== "" ? mb[4].split(".") : [];
  if (pa.length === 0 && pb.length === 0) return 0;
  if (pa.length === 0) return 1;
  if (pb.length === 0) return -1;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa[i];
    const ib = pb[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const aNum = /^(?:0|[1-9]\d*)$/u.test(ia);
    const bNum = /^(?:0|[1-9]\d*)$/u.test(ib);
    if (aNum && bNum) return Number(ia) > Number(ib) ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

/** Reads any currently recorded pre-upgrade backup filename from `storage_meta` so pruning never evicts it. */
export function getProtectedBackupNames(db: DatabaseSync): Set<string> {
  const names = new Set<string>();
  const row = db.prepare("SELECT value FROM storage_meta WHERE key = 'upgrade_backup_file'").get();
  if (typeof row?.value === "string" && row.value.trim() !== "") {
    names.add(basename(row.value.trim()));
  }
  return names;
}

/**
 * Commits `last_app_version` (never overwriting a newer SemVer on accidental downgrade) and clears pending
 * `upgrade_backup_*` markers once startup and all migrations reach `bootStable`.
 */
export function commitBootStable(db: DatabaseSync, appVersion: string | undefined): void {
  if (appVersion === undefined || appVersion.trim() === "") return;
  const prevRow = db.prepare("SELECT value FROM storage_meta WHERE key = 'last_app_version'").get();
  const prevVersion = typeof prevRow?.value === "string" ? prevRow.value : undefined;
  const cmp = prevVersion !== undefined ? compareAppSemver(appVersion, prevVersion) : null;
  if (cmp === -1) {
    // Accidental downgrade: keep the higher `last_app_version` and preserve any pending pre-upgrade snapshot markers.
    return;
  }
  if (prevVersion !== appVersion) {
    db.prepare(
      "INSERT INTO storage_meta (key, value) VALUES ('last_app_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ).run(appVersion);
  }
  db.prepare("DELETE FROM storage_meta WHERE key IN ('upgrade_backup_version', 'upgrade_backup_file')").run();
}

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
    renameWithRetrySync(tmpPath, finalPath);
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
    pruneOldBackups(backupDir, maxRetained, keepSet, now());
  } catch {
    // Ignore transient directory listing errors; next backup will retry cleanup.
  }
  return finalPath;
}

function pruneOldBackups(
  backupDir: string,
  maxRetained: number,
  protectedNames: ReadonlySet<string>,
  nowMs: number,
): void {
  const keep = Math.max(1, maxRetained);
  const entries = readdirSync(backupDir);

  // Clean up orphan `.db.tmp` files older than 1 hour left behind by interrupted prior VACUUM INTO runs.
  for (const name of entries) {
    if (name.startsWith("sokami-") && name.endsWith(".db.tmp")) {
      const fullPath = join(backupDir, name);
      try {
        const ageMs = nowMs - statSync(fullPath).mtimeMs;
        if (ageMs >= STALE_BACKUP_TMP_AGE_MS) {
          rmSync(fullPath, { force: true });
        }
      } catch {
        // Ignore locked or unstatable temp file.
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
    db.exec("PRAGMA journal_size_limit = 67108864");
    if (!existedBeforeOpen) {
      db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    }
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
      const recordedVer = getMeta("upgrade_backup_version");
      const recordedFile = getMeta("upgrade_backup_file");
      const hasLegacyPluginRows =
        prevVersion === undefined &&
        existedBeforeOpen &&
        db.prepare("SELECT 1 FROM storage_migration WHERE plugin <> 'storage' LIMIT 1").get() !== undefined;

      if (!existedBeforeOpen) {
        // Brand-new database: record initial app version immediately (no pre-upgrade snapshot needed).
        upsertMeta.run("last_app_version", appVersion);
      } else {
        const versionCmp = prevVersion !== undefined ? compareAppSemver(appVersion, prevVersion) : null;
        const isDowngrade = versionCmp === -1;
        const isVersionUpgrade =
          !isDowngrade && ((prevVersion !== undefined && prevVersion !== appVersion) || hasLegacyPluginRows);

        if (isVersionUpgrade) {
          // Reuse an existing pre-upgrade backup if this exact target version is retrying after a failed boot before `bootStable`.
          const existingCandidate =
            recordedVer === appVersion && recordedFile !== undefined && recordedFile !== ""
              ? join(directory, "backups", basename(recordedFile))
              : undefined;
          if (existingCandidate !== undefined && existsSync(existingCandidate)) {
            options?.onExistingUpgradeBackup?.(existingCandidate);
          } else {
            const label = prevVersion ?? "legacy";
            const backupPath = createDatabaseBackup(db, directory, label, now);
            upsertMeta.run("upgrade_backup_version", appVersion);
            upsertMeta.run("upgrade_backup_file", basename(backupPath));
            options?.onBackupCreated?.(backupPath);
          }
          // Defer updating `last_app_version` and clearing `upgrade_backup_*` until `commitBootStable()`.
        } else if (!isDowngrade && prevVersion === appVersion) {
          if (recordedVer === appVersion && recordedFile !== undefined && recordedFile !== "") {
            const candidate = join(directory, "backups", basename(recordedFile));
            if (existsSync(candidate)) {
              options?.onExistingUpgradeBackup?.(candidate);
            }
          }
        }
        // On accidental downgrade (`isDowngrade === true`): leave `last_app_version` and existing upgrade backups untouched.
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
