// Opens the one SQLite connection of the Host and prepares it: WAL, foreign keys, and the migration table.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isSokamiError, SokamiError } from "@sokami/contracts";

/** How long a statement waits for a lock held by another connection. Only other programs can hold one. */
export const BUSY_TIMEOUT_MS = 1000;

/** The version of the structure `storage` itself owns: the `storage_migration` table. */
export const STORAGE_SCHEMA_VERSION = 1;

/** `code` values of the `SokamiError` thrown by `ctx.storage` and by this plugin's start. */
export const StorageErrorCode = {
  openFailed: "storage.open_failed",
  newerSchema: "storage.newer_schema",
  migrationFailed: "storage.migration_failed",
} as const;
export type StorageErrorCode = (typeof StorageErrorCode)[keyof typeof StorageErrorCode];

const CREATE_MIGRATION_TABLE = `
CREATE TABLE IF NOT EXISTS storage_migration (
  plugin     TEXT    NOT NULL PRIMARY KEY,
  version    INTEGER NOT NULL CHECK (version >= 1),
  applied_at INTEGER NOT NULL
) STRICT;
`;

/**
 * Creates the data directory and opens `sokami.db` in it. Throws `storage.open_failed`, or
 * `storage.newer_schema` when the file was written by a newer `storage`. Never deletes, renames or
 * rebuilds the file.
 */
export function openDatabase(directory: string, now: () => number): DatabaseSync {
  const path = join(directory, "sokami.db");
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
