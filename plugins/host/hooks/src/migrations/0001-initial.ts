// Initial schema for `@sokami/host-hooks`: project hook Trust-by-SHA256-Digest records.

import type { Migration } from "@sokami/host-storage";

export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE hooks_project_trust (
  project_id TEXT NOT NULL,
  source TEXT NOT NULL,
  config_digest TEXT NOT NULL,
  trusted_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, source)
);
`,
};
