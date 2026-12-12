import type { Migration } from "@sokami/host-storage";

// The recovery journal belongs to the session. It must outlive both the removed turns and their GC.
export const checkpointJournal: Migration = {
  version: 3,
  sql: `
ALTER TABLE changes_file ADD COLUMN origin TEXT NOT NULL DEFAULT 'unknown'
  CHECK(origin IN ('fileTool','command','unknown'));

CREATE TABLE changes_restore (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  anchor_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('applying','available','recovering','interrupted'))
) STRICT;
CREATE INDEX changes_restore_session ON changes_restore(session_id);
CREATE TABLE changes_restore_file (
  restore_id TEXT NOT NULL REFERENCES changes_restore(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  display TEXT NOT NULL,
  previous_hash TEXT,
  target_hash TEXT,
  attempted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (restore_id,path)
) STRICT;
`,
};
