import type { Migration } from "@sokami/host-storage";

/** Preserve all existing draft revisions, text and resource references. */
export const draftQuotes: Migration = {
  version: 10,
  sql: "ALTER TABLE sessions_draft ADD COLUMN quotes_json TEXT NOT NULL DEFAULT '[]';",
};
