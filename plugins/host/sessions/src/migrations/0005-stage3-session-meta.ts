// Schema 5 of `sessions`: subagent lineage, managed Git worktree binding, archive, pin, and tags metadata.

import type { Migration } from "@sokami/host-storage";

export const stage3SessionMeta: Migration = {
  version: 5,
  sql: `
ALTER TABLE sessions_summary ADD COLUMN parent_session_id TEXT;
ALTER TABLE sessions_summary ADD COLUMN kind TEXT NOT NULL DEFAULT 'root' CHECK (kind IN ('root', 'subagent'));
ALTER TABLE sessions_summary ADD COLUMN agent_role TEXT;
ALTER TABLE sessions_summary ADD COLUMN delegation_depth INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions_summary ADD COLUMN worktree_id TEXT;
ALTER TABLE sessions_summary ADD COLUMN worktree_path TEXT;
ALTER TABLE sessions_summary ADD COLUMN worktree_branch TEXT;
ALTER TABLE sessions_summary ADD COLUMN worktree_base_branch TEXT;
ALTER TABLE sessions_summary ADD COLUMN archived_at INTEGER;
ALTER TABLE sessions_summary ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions_summary ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
CREATE INDEX IF NOT EXISTS idx_sessions_summary_parent ON sessions_summary (parent_session_id);
`,
};
