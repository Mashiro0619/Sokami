import type { Migration } from "@sokami/host-storage";

// A restart reads outstanding work, even when a manual compaction has no running turn.
export const recoveryIndex: Migration = {
  version: 11,
  sql: `
CREATE INDEX sessions_event_by_turn ON sessions_event (session_id, turn_id, seq);
CREATE INDEX sessions_running ON sessions_summary (session_id) WHERE last_turn_status = 'running';
CREATE INDEX sessions_unpaused ON sessions_queued_message (session_id) WHERE paused = 0;

CREATE TABLE sessions_pending_compaction (
  session_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (session_id, item_id)
) STRICT;

INSERT INTO sessions_pending_compaction (session_id, item_id, seq)
SELECT session_id, json_extract(body_json,'$.itemId'), seq FROM sessions_event
WHERE type = 'compaction.requested';

DELETE FROM sessions_pending_compaction WHERE (session_id, item_id) IN (
  SELECT session_id, json_extract(body_json,'$.itemId') FROM sessions_event WHERE type = 'compaction.completed'
);

CREATE TRIGGER sessions_compaction_request AFTER INSERT ON sessions_event
WHEN NEW.type = 'compaction.requested'
BEGIN
  INSERT INTO sessions_pending_compaction VALUES (NEW.session_id, json_extract(NEW.body_json,'$.itemId'), NEW.seq);
END;
CREATE TRIGGER sessions_compaction_result AFTER INSERT ON sessions_event
WHEN NEW.type = 'compaction.completed'
BEGIN
  DELETE FROM sessions_pending_compaction WHERE session_id = NEW.session_id AND item_id = json_extract(NEW.body_json,'$.itemId');
END;
CREATE TRIGGER sessions_compaction_cleanup AFTER DELETE ON sessions_summary
BEGIN
  DELETE FROM sessions_pending_compaction WHERE session_id = OLD.session_id;
END;
`,
};
