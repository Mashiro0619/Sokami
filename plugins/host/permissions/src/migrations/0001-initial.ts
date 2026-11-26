// Initial schema for `@sokami/host-permissions`: persistent allow/deny rules and per-session permission modes.

import type { Migration } from "@sokami/host-storage";

export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE permissions_rule (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  project_id TEXT,
  tool_name TEXT NOT NULL,
  pattern_json TEXT NOT NULL,
  decision TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_permissions_rule_scope_project
  ON permissions_rule (scope, project_id, tool_name);

CREATE TABLE permissions_session_mode (
  session_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`,
};
