// Schema 1 of `resources`: content-addressed blobs, per-resource handles and cached image variants.

import type { Migration } from "@sokami/host-storage";

export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE resources_blob (
  sha256     TEXT    PRIMARY KEY,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  mime_type  TEXT    NOT NULL,
  ref_count  INTEGER NOT NULL CHECK (ref_count >= 0),
  created_at INTEGER NOT NULL
);

CREATE TABLE resources_resource (
  id         TEXT    PRIMARY KEY,
  sha256     TEXT    NOT NULL REFERENCES resources_blob(sha256),
  session_id TEXT,
  kind       TEXT    NOT NULL,
  filename   TEXT,
  mime_type  TEXT    NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  width      INTEGER,
  height     INTEGER,
  meta_json  TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_resources_resource_session
  ON resources_resource (session_id);

CREATE TABLE resources_session_ref (
  resource_id TEXT    NOT NULL REFERENCES resources_resource(id) ON DELETE CASCADE,
  session_id  TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (resource_id, session_id)
);

CREATE INDEX idx_resources_session_ref_session
  ON resources_session_ref (session_id);

CREATE TABLE resources_variant (
  source_sha256  TEXT    NOT NULL REFERENCES resources_blob(sha256) ON DELETE CASCADE,
  profile_key    TEXT    NOT NULL,
  variant_sha256 TEXT    NOT NULL,
  width          INTEGER NOT NULL CHECK (width > 0),
  height         INTEGER NOT NULL CHECK (height > 0),
  mime_type      TEXT    NOT NULL,
  size_bytes     INTEGER NOT NULL CHECK (size_bytes > 0),
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (source_sha256, profile_key)
);
`,
};
