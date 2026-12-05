// Host plugin `storage`: the Host's SQLite database. Provides ctx.storage.

import type { Context } from "@deepseek-ai/cordis";
// Type only: it brings in the declaration of ctx.platform.
import type {} from "@sokami/host-platform";
import { openDatabase } from "./database.ts";
import { StorageService } from "./service.ts";

export { createDatabaseBackup, MAX_RETAINED_BACKUPS, StorageErrorCode } from "./database.ts";
export type { Migration, StorageService, StorageServiceOptions } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    storage: StorageService;
  }
}

export const name = "storage";
export const inject = ["platform"];

/** Opens the database and provides the service. Throws `storage.open_failed`, `storage.newer_schema`, or `storage.backup_failed`. */
export function apply(ctx: Context): void {
  const logger = ctx.logger;
  const dataDir = ctx.platform.paths().data;
  const appVersion = ctx.platform.appVersion;
  let initialBackupPath: string | null = null;
  const db = openDatabase(dataDir, Date.now, {
    appVersion,
    onBackupCreated: (backupPath) => {
      initialBackupPath = backupPath;
      logger.info("created pre-upgrade database backup", { backupPath, appVersion });
    },
    onExistingUpgradeBackup: (backupPath) => {
      initialBackupPath = backupPath;
    },
  });
  // Plugins that use the database finish their cleanup before this one runs.
  ctx.effect(() => () => {
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (error) {
      // The WAL file stays; SQLite recovers from it at the next open.
      logger.warn("wal checkpoint failed", { error });
    }
    db.close();
  });
  new StorageService(ctx, db, Date.now, { dataDirectory: dataDir, appVersion, initialBackupPath });
}
