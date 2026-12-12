// SQLite migrations for `@sokami/host-subagents` persistent mailbox outbox.

import type { Migration } from "@sokami/host-storage";

export const SUBAGENT_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE subagent_mailbox_outbox (
        receipt_key TEXT PRIMARY KEY,
        parent_session_id TEXT NOT NULL,
        child_session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'consumed')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX idx_subagent_mailbox_parent_state
        ON subagent_mailbox_outbox (parent_session_id, state, created_at ASC);
    `,
  },
  { version: 2, sql: `ALTER TABLE subagent_mailbox_outbox ADD COLUMN failure TEXT;` },
];
