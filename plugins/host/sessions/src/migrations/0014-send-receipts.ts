import type { Migration } from "@sokami/host-storage";

// Keep the idempotency key after session deletion. A delayed retry must not recreate deleted work.
export const sendReceipts: Migration = {
  version: 14,
  sql: `
    CREATE TABLE sessions_send_receipt (
      operation_id TEXT PRIMARY KEY,
      origin TEXT NOT NULL,
      digest TEXT NOT NULL,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','succeeded','failed','interrupted')),
      turn_id TEXT,
      message_id TEXT,
      position INTEGER,
      created_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX sessions_pending_send ON sessions_send_receipt(status) WHERE status = 'pending';
  `,
};
