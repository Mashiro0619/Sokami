// Initial SQLite schema for `@sokami/host-changes`: turn metadata, per-file snapshot records, and undo/redo actions.

import type { Migration } from "@sokami/host-storage";

export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE changes_turn (
  session_id     TEXT NOT NULL,
  turn_id        TEXT NOT NULL,
  cwd            TEXT NOT NULL,
  tracked_by_git INTEGER NOT NULL,
  shell_calls    INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (session_id, turn_id)
) STRICT;

CREATE TABLE changes_file (
  session_id      TEXT NOT NULL,
  turn_id         TEXT NOT NULL,
  path            TEXT NOT NULL,
  display         TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('added', 'modified', 'deleted')),
  before_hash     TEXT,
  after_hash      TEXT,
  override_hash   TEXT,
  before_size     INTEGER,
  after_size      INTEGER,
  stored          INTEGER NOT NULL,
  unstored_reason TEXT,
  binary          INTEGER NOT NULL DEFAULT 0,
  additions       INTEGER,
  deletions       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('git', 'tool', 'both')),
  state           TEXT NOT NULL CHECK (state IN ('applied', 'reverted')),
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (session_id, turn_id, path)
) STRICT;

CREATE INDEX changes_file_session_idx ON changes_file (session_id, turn_id);

CREATE TABLE changes_action (
  session_id TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  turn_id    TEXT NOT NULL,
  action     TEXT NOT NULL CHECK (action IN ('undo', 'redo')),
  forced     INTEGER NOT NULL DEFAULT 0,
  paths_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq)
) STRICT;
`,
};
