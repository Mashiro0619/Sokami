// Migration 1 of `settings`: the key-value table.

import type { Migration } from "@sokami/host-storage";

/** Creates `settings_entry`: one row per saved key. */
export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE settings_entry (
  key        TEXT    NOT NULL PRIMARY KEY,
  value_json TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
`,
};
