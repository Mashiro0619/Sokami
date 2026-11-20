// Migration 1 of `projects`: the project table and the uniqueness of a folder among registered projects.

import type { Migration } from "@sokami/host-storage";

/** Creates `projects_project`. Rows are never deleted: removing a project sets `removed_at`. */
export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE projects_project (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  path       TEXT NOT NULL,
  path_key   TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  removed_at INTEGER
) STRICT;

CREATE UNIQUE INDEX projects_project_path_key_idx ON projects_project (path_key) WHERE removed_at IS NULL;
`,
};
