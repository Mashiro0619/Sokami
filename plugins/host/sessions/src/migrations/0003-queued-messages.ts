// Migration 3 of `sessions`: persistent Steer/Queue pending messages per session.

import type { Migration } from "@sokami/host-storage";

export const queuedMessages: Migration = {
  version: 3,
  sql: `
CREATE TABLE sessions_queued_message (
  id               TEXT    PRIMARY KEY,
  session_id       TEXT    NOT NULL,
  mode             TEXT    NOT NULL CHECK (mode IN ('steer', 'queue')),
  position         INTEGER NOT NULL,
  text             TEXT    NOT NULL,
  attachments_json TEXT,
  mentions_json    TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_sessions_queued_session
  ON sessions_queued_message (session_id, mode, position);
`,
};
