import type { Migration } from "@sokami/host-storage";

// Rebuildable projections. Ordering keys are event sequences, never offsets into a growing list.
export const historyPages: Migration = {
  version: 12,
  sql: `
CREATE TABLE sessions_history (
  session_id TEXT PRIMARY KEY, through_seq INTEGER NOT NULL, generation INTEGER NOT NULL,
  turn_count INTEGER NOT NULL, metadata TEXT NOT NULL
) STRICT;
CREATE TABLE sessions_history_turn (
  session_id TEXT NOT NULL, turn_id TEXT NOT NULL, first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL,
  ordinal INTEGER NOT NULL, turn_json TEXT NOT NULL, has_step INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(session_id,turn_id), UNIQUE(session_id,first_seq)
) STRICT;
CREATE INDEX sessions_changed_turn ON sessions_history_turn(session_id,last_seq);
CREATE TABLE sessions_history_item (
  session_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL,
  first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL, item_json TEXT NOT NULL, full_json TEXT,
  PRIMARY KEY(session_id,turn_id,item_id), UNIQUE(session_id,turn_id,first_seq)
) STRICT;
CREATE TRIGGER sessions_history_edit AFTER UPDATE ON sessions_event
BEGIN
  DELETE FROM sessions_history WHERE session_id IN (OLD.session_id,NEW.session_id);
END;
CREATE TRIGGER sessions_history_erase AFTER DELETE ON sessions_event
BEGIN
  DELETE FROM sessions_history WHERE session_id=OLD.session_id;
END;
CREATE TRIGGER sessions_history_cleanup AFTER DELETE ON sessions_summary
BEGIN
  DELETE FROM sessions_history WHERE session_id=OLD.session_id;
  DELETE FROM sessions_history_item WHERE session_id=OLD.session_id;
  DELETE FROM sessions_history_turn WHERE session_id=OLD.session_id;
END;
`,
};
