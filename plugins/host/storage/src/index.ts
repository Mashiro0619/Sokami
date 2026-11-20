// Host plugin `storage`: the Host's SQLite database. Provides ctx.storage.

import type { Context } from "@deepseek-ai/cordis";
// Type only: it brings in the declaration of ctx.platform.
import type {} from "@sokami/host-platform";
import { openDatabase } from "./database.ts";
import { StorageService } from "./service.ts";

export { StorageErrorCode } from "./database.ts";
export type { Migration, StorageService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    storage: StorageService;
  }
}

export const name = "storage";
export const inject = ["platform"];

/** Opens the database and provides the service. Throws `storage.open_failed` or `storage.newer_schema`. */
export function apply(ctx: Context): void {
  const logger = ctx.logger;
  const db = openDatabase(ctx.platform.paths().data, Date.now);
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
  new StorageService(ctx, db, Date.now);
}
