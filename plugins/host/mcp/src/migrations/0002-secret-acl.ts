// Migration 2 for `@sokami/host-mcp`: explicit per-server credential grant table so `${secret:crd_...}`
// cannot read model provider API keys or another MCP server's OAuth credentials.

import type { Migration } from "@sokami/host-storage";

export const secretAcl: Migration = {
  version: 2,
  sql: `
CREATE TABLE IF NOT EXISTS mcp_secret_grants (
  credential_id TEXT NOT NULL,
  server_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (credential_id, server_key)
);
CREATE INDEX IF NOT EXISTS idx_mcp_secret_grants_server ON mcp_secret_grants (server_key);
`,
};
