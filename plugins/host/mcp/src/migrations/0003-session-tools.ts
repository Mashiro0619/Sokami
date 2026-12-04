// Migration 3 for `@sokami/host-mcp`: persist deferred MCP tools activated per session across Host restarts.

import type { Migration } from "@sokami/host-storage";

export const sessionTools: Migration = {
  version: 3,
  sql: `
CREATE TABLE IF NOT EXISTS mcp_session_activated_tools (
  session_id TEXT NOT NULL,
  exposed_name TEXT NOT NULL,
  activated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, exposed_name)
);
CREATE INDEX IF NOT EXISTS idx_mcp_session_tools_session ON mcp_session_activated_tools (session_id);
`,
};
