import type { Migration } from "@sokami/host-storage";

export const historyTimeline: Migration = {
  version: 15,
  sql: `
 CREATE TABLE sessions_history_timeline (
  session_id TEXT NOT NULL, seq INTEGER NOT NULL, turn_id TEXT, item_id TEXT,
  entry_json TEXT NOT NULL, full_json TEXT,
  PRIMARY KEY(session_id,seq)
 ) STRICT, WITHOUT ROWID;
 CREATE INDEX sessions_history_switches ON sessions_history_timeline(session_id,turn_id)
 WHERE item_id IS NULL;
 CREATE TRIGGER sessions_timeline_cleanup AFTER DELETE ON sessions_summary
 BEGIN
   DELETE FROM sessions_history_timeline WHERE session_id=OLD.session_id;
 END;
 -- Only sessions with inline timeline data need to rebuild their head.
 DELETE FROM sessions_history WHERE json_type(metadata,'$.compactions') IS NOT NULL OR json_type(metadata,'$.markers') IS NOT NULL;
 `,
};
