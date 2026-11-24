// Migration 1 of `sessions`: the event log, the summaries and the drafts.

import type { Migration } from "@sokami/host-storage";

/** Creates `sessions_event`, `sessions_summary` and `sessions_draft`. No foreign keys between them. */
export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE sessions_event (
  session_id TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  type       TEXT NOT NULL,
  turn_id    TEXT,
  created_at INTEGER NOT NULL,
  body_json  TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
) STRICT;

CREATE TABLE sessions_summary (
  session_id                 TEXT PRIMARY KEY,
  project_id                 TEXT,
  title                      TEXT NOT NULL,
  model_id                   TEXT NOT NULL,
  reasoning                  TEXT NOT NULL,
  created_at                 INTEGER NOT NULL,
  last_activity_at           INTEGER NOT NULL,
  last_turn_id               TEXT,
  last_turn_status           TEXT CHECK (last_turn_status IN ('running', 'completed', 'interrupted', 'failed')),
  last_turn_interrupt_reason TEXT CHECK (last_turn_interrupt_reason IN ('user', 'host_shutdown', 'host_restarted'))
) STRICT;

CREATE TABLE sessions_draft (
  kind      TEXT NOT NULL CHECK (kind IN ('session', 'new')),
  target_id TEXT NOT NULL,
  text      TEXT NOT NULL,
  PRIMARY KEY (kind, target_id)
) STRICT;
`,
};
