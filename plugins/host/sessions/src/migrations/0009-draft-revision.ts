import type { Migration } from "@sokami/host-storage";

// An explicitly cleared draft keeps its revision, so a stale client cannot resurrect it.
export const draftRevision: Migration = {
  version: 9,
  sql: `
ALTER TABLE sessions_draft ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0);
`,
};
