// Adds `summary` column to `memory_tombstone` so anti-resurrection checks can detect reworded duplicates.

import type { Migration } from "@sokami/host-storage";

export const tombstoneSummary: Migration = {
  version: 2,
  sql: `
ALTER TABLE memory_tombstone ADD COLUMN summary TEXT NOT NULL DEFAULT '';
`,
};
