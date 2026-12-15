// StorageService: ctx.storage. Migrations per plugin, prepared statements and synchronous transactions.

import { existsSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { type Context, Service } from "@deepseek-ai/cordis";
import { SokamiError } from "@sokami/contracts";
import {
  commitBootStable,
  createDatabaseBackup,
  getProtectedBackupNames,
  MAX_RETAINED_BACKUPS,
  StorageErrorCode,
} from "./database.ts";

export interface StorageServiceOptions {
  /** Data directory where `<dataDir>/backups/` snapshots are stored before upgrading existing plugin schemas. */
  readonly dataDirectory?: string;
  /** Current Host app version string used to label automatic pre-migration backups. */
  readonly appVersion?: string;
  /** Backup path already created during `openDatabase` for this boot, if any. */
  readonly initialBackupPath?: string | null;
}

/** One step of a plugin's schema. Versions start at 1 and are consecutive. */
export interface Migration {
  version: number;
  /** One or more SQL statements. No transaction control, no PRAGMA. */
  sql: string;
}

/** `ctx.storage`. Every method is synchronous. */
export class StorageService extends Service {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly dataDirectory: string | undefined;
  private readonly appVersion: string | undefined;
  private bootBackupPath: string | null;
  /** How many `transaction()` calls are on the stack. */
  private depth = 0;
  /** The first error thrown by a nested call of the current outermost transaction. */
  private innerFailure: { error: unknown } | undefined;
  /** True once a failed ROLLBACK or lingering SQLite transaction left the connection unsafe to reuse (F-P1-11). */
  private poisoned = false;

  /** True once an unrecoverable transaction/rollback failure poisoned this connection. */
  get isPoisoned(): boolean {
    return this.poisoned;
  }

  constructor(ctx: Context, db: DatabaseSync, now: () => number, options?: StorageServiceOptions) {
    super(ctx, "storage");
    this.db = db;
    this.now = now;
    this.dataDirectory = options?.dataDirectory;
    this.appVersion = options?.appVersion;
    this.bootBackupPath = options?.initialBackupPath ?? null;
  }

  /** A projection read inside a transaction may still roll back. */
  get inTransaction(): boolean {
    return this.db.isTransaction;
  }

  /** Absolute path of the automatic backup taken during this Host boot, or `null` if none was needed. */
  lastBackupPath(): string | null {
    return this.bootBackupPath;
  }

  /** Commits `last_app_version` and clears pending upgrade-backup markers once Host startup reaches `bootStable`. */
  markBootStable(): void {
    commitBootStable(this.db, this.appVersion);
  }

  /**
   * Brings one plugin's schema to the newest version the code knows, in one transaction. Throws
   * `storage.newer_schema` when the database is ahead of the code and `storage.migration_failed` when a
   * step fails; in both cases nothing of this call is kept.
   */
  migrate(plugin: string, migrations: readonly Migration[]): void {
    if (migrations.some((migration, index) => migration.version !== index + 1)) {
      throw new Error(`storage.migrate("${plugin}"): versions must be 1..n in order`);
    }
    // Enforce strict `ext_<safeId>__` SQLite namespace boundary for external plugin migrations (F-P1-56).
    if (plugin.startsWith("ext.")) {
      const extId = plugin.slice(4);
      if (!/^(?!.*--)[a-z][a-z0-9-]{2,31}$/.test(extId)) {
        throw new SokamiError(
          StorageErrorCode.migrationFailed,
          `Invalid external plugin migration namespace "${plugin}"`,
        );
      }
      const expectedPrefix = `ext_${extId.replaceAll("-", "_")}__`;
      for (const migration of migrations) {
        const cleaned = migration.sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
        if (/\b(?:ATTACH|DETACH|PRAGMA)\b/i.test(cleaned)) {
          throw new SokamiError(
            StorageErrorCode.migrationFailed,
            `External plugin migration "${plugin}" v${migration.version} may not execute ATTACH/DETACH/PRAGMA`,
          );
        }
        const ddlRe =
          /\b(?:CREATE\s+(?:TEMP(?:ORARY)?\s+)?(?:UNIQUE\s+)?(?:TABLE|VIEW|TRIGGER|INDEX)|ALTER\s+TABLE|DROP\s+(?:TABLE|VIEW|TRIGGER|INDEX))\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))/gi;
        for (const match of cleaned.matchAll(ddlRe)) {
          const ident = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? "").toLowerCase();
          if (!ident.startsWith(expectedPrefix)) {
            throw new SokamiError(
              StorageErrorCode.migrationFailed,
              `External plugin migration "${plugin}" v${migration.version} references out-of-namespace SQLite object "${ident}" (expected prefix "${expectedPrefix}")`,
            );
          }
        }
      }
    }
    const db = this.db;
    if (db.isTransaction) {
      throw new Error(`storage.migrate("${plugin}"): cannot run inside an active transaction`);
    }
    const codeVersion = migrations.length;

    // Verify any cached boot backup path still exists on disk before reusing it.
    if (this.bootBackupPath !== null && !existsSync(this.bootBackupPath)) {
      this.bootBackupPath = null;
    }

    // Take at most one atomic `VACUUM INTO` backup per boot BEFORE entering `BEGIN IMMEDIATE`
    // whenever an already-initialized plugin schema is about to advance (`existing > 0 && target > existing`).
    if (this.bootBackupPath === null && this.dataDirectory !== undefined) {
      const preRow = db.prepare("SELECT version FROM storage_migration WHERE plugin = ?").get(plugin);
      const preVersion = typeof preRow?.version === "number" ? preRow.version : 0;
      if (preVersion > 0 && codeVersion > preVersion) {
        const protectedNames = getProtectedBackupNames(db);
        const backupPath = createDatabaseBackup(
          db,
          this.dataDirectory,
          this.appVersion ?? "pre-migrate",
          this.now,
          MAX_RETAINED_BACKUPS,
          protectedNames,
        );
        this.bootBackupPath = backupPath;
        // Persist backup filename in `storage_meta` so repeated crash-loop retries never prune the clean pre-migrate snapshot.
        const backupName = backupPath.replaceAll("\\", "/").split("/").at(-1);
        if (backupName !== undefined && backupName !== "") {
          db.prepare(
            "INSERT INTO storage_meta (key, value) VALUES ('upgrade_backup_file', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          ).run(backupName);
        }
      }
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare("SELECT version FROM storage_migration WHERE plugin = ?").get(plugin);
      const databaseVersion = typeof row?.version === "number" ? row.version : 0;
      if (databaseVersion > codeVersion) {
        throw new SokamiError(StorageErrorCode.newerSchema, "the database was created by a newer version", {
          details: { plugin, databaseVersion, codeVersion },
        });
      }
      for (const migration of migrations.slice(databaseVersion)) {
        const details = {
          plugin,
          version: migration.version,
          ...(this.bootBackupPath !== null ? { backupPath: this.bootBackupPath } : {}),
        };
        try {
          db.exec(migration.sql);
        } catch (error) {
          throw new SokamiError(
            StorageErrorCode.migrationFailed,
            `migration ${migration.version} of "${plugin}" failed`,
            { details, cause: error },
          );
        }
        if (!db.isTransaction) {
          // The SQL committed or rolled back on its own; what ran before it may already be kept.
          throw new SokamiError(
            StorageErrorCode.migrationFailed,
            `migration ${migration.version} of "${plugin}" must not contain transaction control statements`,
            { details },
          );
        }
      }
      try {
        if (databaseVersion < codeVersion) {
          db.prepare(
            "INSERT INTO storage_migration (plugin, version, applied_at) VALUES (?, ?, ?) " +
              "ON CONFLICT (plugin) DO UPDATE SET version = excluded.version, applied_at = excluded.applied_at",
          ).run(plugin, codeVersion, this.now());
        }
        db.exec("COMMIT");
      } catch (error) {
        throw new SokamiError(StorageErrorCode.migrationFailed, `migration ${codeVersion} of "${plugin}" failed`, {
          details: {
            plugin,
            version: codeVersion,
            ...(this.bootBackupPath !== null ? { backupPath: this.bootBackupPath } : {}),
          },
          cause: error,
        });
      }
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /** Compiles a statement. Compile once in `apply`, after `migrate`, and reuse it. */
  prepare(sql: string): StatementSync {
    return this.db.prepare(sql);
  }

  /**
   * Runs `fn` in a transaction and returns what it returns. A nested call joins the outermost transaction.
   * `fn` must be synchronous. Once anything inside has thrown, the whole transaction is rolled back, even
   * when an outer callback caught the error.
   */
  transaction<T>(fn: () => T): T {
    if (this.poisoned) {
      throw new Error(
        "storage.transaction: database connection is poisoned after an unrecoverable transaction failure",
      );
    }
    if (this.depth > 0) {
      this.depth += 1;
      try {
        return checked(fn());
      } catch (error) {
        this.innerFailure ??= { error };
        throw error;
      } finally {
        this.depth -= 1;
      }
    }
    if (this.db.isTransaction) {
      this.poisoned = true;
      throw new Error("storage.transaction: unexpected open transaction before BEGIN IMMEDIATE; connection poisoned");
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.depth = 1;
    this.innerFailure = undefined;
    let result: T;
    try {
      result = checked(fn());
    } catch (error) {
      this.rollbackOrPoison(error);
      throw error;
    } finally {
      this.depth = 0;
    }
    const inner = this.takeInnerFailure();
    if (inner !== undefined) {
      const innerErr = new Error("storage.transaction: an inner failure was caught inside the transaction", {
        cause: inner.error,
      });
      this.rollbackOrPoison(innerErr);
      throw innerErr;
    }
    try {
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollbackOrPoison(error);
      throw error;
    }
    if (this.db.isTransaction) {
      this.poisoned = true;
      throw new Error("storage.transaction: connection remained in transaction after COMMIT; connection poisoned");
    }
    return result;
  }

  /**
   * Removes every SQLite trigger, view, and table belonging to external plugin `pluginId` (`ext_<safeId>__*`,
   * double underscore delimiter so `foo` never collides with `foo-bar`, matched case-insensitively)
   * along with its `storage_migration` row (`ext.<id>`).
   */
  purgeExternalPlugin(pluginId: string): { readonly droppedObjects: number; readonly removedMigration: boolean } {
    if (!/^(?!.*--)[a-z][a-z0-9-]{2,31}$/.test(pluginId)) {
      throw new Error(`storage.purgeExternalPlugin: invalid external plugin id "${pluginId}"`);
    }
    const prefix = `ext_${pluginId.replaceAll("-", "_")}__`;
    const quoteIdent = (ident: string): string => `"${ident.replaceAll('"', '""')}"`;

    // Temporarily disable FK enforcement outside the transaction so cyclic FKs between tables of the same plugin drop cleanly.
    const toggleForeignKeys = !this.db.isTransaction;
    if (toggleForeignKeys) this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      return this.transaction(() => {
        const rows = this.db
          .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('trigger', 'view', 'table') ORDER BY name")
          .all() as { type?: unknown; name?: unknown }[];

        const triggers: string[] = [];
        const views: string[] = [];
        const tables: string[] = [];
        for (const row of rows) {
          if (typeof row.type !== "string" || typeof row.name !== "string") continue;
          if (!row.name.toLowerCase().startsWith(prefix)) continue;
          if (row.type === "trigger") triggers.push(row.name);
          else if (row.type === "view") views.push(row.name);
          else if (row.type === "table") tables.push(row.name);
        }

        let droppedObjects = 0;
        for (const name of triggers) {
          this.db.exec(`DROP TRIGGER IF EXISTS ${quoteIdent(name)}`);
          droppedObjects += 1;
        }
        for (const name of views) {
          this.db.exec(`DROP VIEW IF EXISTS ${quoteIdent(name)}`);
          droppedObjects += 1;
        }
        // Drop tables in passes so child tables referencing parent tables inside the same plugin drop first even inside nested tx.
        let remaining = [...tables];
        let lastError: unknown;
        for (let pass = 0; pass < tables.length && remaining.length > 0; pass += 1) {
          const next: string[] = [];
          for (const name of remaining) {
            try {
              this.db.exec(`DROP TABLE IF EXISTS ${quoteIdent(name)}`);
              droppedObjects += 1;
            } catch (error) {
              lastError = error;
              next.push(name);
            }
          }
          if (next.length === remaining.length) break;
          remaining = next;
        }
        if (remaining.length > 0) {
          throw new Error(`storage.purgeExternalPlugin("${pluginId}"): could not drop tables ${remaining.join(", ")}`, {
            cause: lastError,
          });
        }

        const deleted = this.db.prepare("DELETE FROM storage_migration WHERE plugin = ?").run(`ext.${pluginId}`);
        return { droppedObjects, removedMigration: Number(deleted.changes) > 0 };
      });
    } finally {
      if (toggleForeignKeys) this.db.exec("PRAGMA foreign_keys = ON");
    }
  }

  // A method, so that the compiler does not assume the field is still what the outermost call assigned:
  // nested calls set it while `fn` runs.
  private takeInnerFailure(): { error: unknown } | undefined {
    const failure = this.innerFailure;
    this.innerFailure = undefined;
    return failure;
  }

  private rollback(): void {
    if (!this.db.isTransaction) return;
    try {
      this.db.exec("ROLLBACK");
    } catch (error) {
      this.poisoned = true;
      throw error;
    }
    if (this.db.isTransaction) {
      this.poisoned = true;
      throw new Error("storage.transaction: connection remained inside an open transaction after ROLLBACK");
    }
  }

  private rollbackOrPoison(primaryError: unknown): void {
    try {
      this.rollback();
    } catch (rollbackError) {
      this.poisoned = true;
      throw new AggregateError(
        [primaryError, rollbackError],
        "storage.transaction: transaction failed and ROLLBACK failed; database connection poisoned",
      );
    }
  }
}

// A transaction cannot span an await: other writes would get mixed into it while it waits.
function checked<T>(result: T): T {
  if (typeof result === "object" && result !== null && "then" in result && typeof result.then === "function") {
    throw new Error("storage.transaction callback must be synchronous");
  }
  return result;
}
