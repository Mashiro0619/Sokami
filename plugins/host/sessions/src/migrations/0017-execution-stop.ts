import type { Migration } from "@sokami/host-storage";

// A disconnected client may only inspect its frozen set. Do not infer exit from a Host restart.
export const executionStop: Migration = {
  version: 17,
  sql: `CREATE TABLE sessions_execution_stop(
  operation_id TEXT PRIMARY KEY, scope TEXT NOT NULL, started_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('stopping','settled','interrupted')),
  results TEXT NOT NULL
 ) STRICT, WITHOUT ROWID;
 CREATE INDEX sessions_execution_pending ON sessions_execution_stop(state) WHERE state='stopping';`,
};
