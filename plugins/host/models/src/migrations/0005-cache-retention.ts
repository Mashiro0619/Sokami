// Migration 5 of `models`: three-state prompt cache retention (`none` | `short` | `long`) replacing boolean `prompt_cache`.

import type { Migration } from "@sokami/host-storage";

/** Adds `cache_retention` on providers/models, migrates existing `prompt_cache` values, and drops `prompt_cache`. */
export const cacheRetentionMigration: Migration = {
  version: 5,
  sql: `
ALTER TABLE models_provider ADD COLUMN cache_retention TEXT NOT NULL DEFAULT 'short';
UPDATE models_provider SET cache_retention = CASE WHEN prompt_cache = 0 THEN 'none' ELSE 'short' END;
ALTER TABLE models_provider DROP COLUMN prompt_cache;

ALTER TABLE models_model ADD COLUMN cache_retention TEXT;
UPDATE models_model SET cache_retention = CASE WHEN prompt_cache = 0 THEN 'none' WHEN prompt_cache = 1 THEN 'short' ELSE NULL END;
ALTER TABLE models_model DROP COLUMN prompt_cache;
`,
};
