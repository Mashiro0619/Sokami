// Initial schema for `@sokami/host-mcp`: project `.mcp.json` Trust-by-Digest table, per-project server overrides, and OAuth credential pointers.

import type { Migration } from "@sokami/host-storage";

export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE mcp_project_trust (
  project_id TEXT NOT NULL,
  server_name TEXT NOT NULL,
  config_digest TEXT NOT NULL,
  trusted_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, server_name)
);

CREATE TABLE mcp_server_overrides (
  server_key TEXT PRIMARY KEY,
  enabled INTEGER,
  tool_loading TEXT,
  disabled_tools_json TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE mcp_oauth_state (
  server_key TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`,
};
