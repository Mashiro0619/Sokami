// Migration 1 of `remote`: paired device registry (stores SHA-256 token hashes only, never plaintext tokens).

import type { Migration } from "@sokami/host-storage";

export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE remote_device (
  id           TEXT    NOT NULL PRIMARY KEY,
  name         TEXT    NOT NULL,
  token_hash   TEXT    NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER,
  last_ip      TEXT,
  revoked_at   INTEGER
) STRICT;

CREATE INDEX idx_remote_device_active ON remote_device(revoked_at, created_at);
`,
};
