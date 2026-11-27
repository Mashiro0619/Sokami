// Initial schema for `@sokami/host-memory`: anti-resurrection tombstones and per-session distillation watermarks.

import type { Migration } from "@sokami/host-storage";

export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE memory_tombstone (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  project_id TEXT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  deleted_at INTEGER NOT NULL
);

CREATE INDEX idx_memory_tombstone_scope_project
  ON memory_tombstone (scope, project_id, slug);

CREATE TABLE memory_watermark (
  session_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`,
};
