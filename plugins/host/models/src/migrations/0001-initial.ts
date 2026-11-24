// Migration 1 of `models`: providers and their models.

import type { Migration } from "@sokami/host-storage";

/** Creates `models_provider` and `models_model`. A provider's models go with it. */
export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE models_provider (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  protocol      TEXT NOT NULL,
  base_url      TEXT NOT NULL,
  credential_id TEXT,
  key_hint      TEXT,
  headers_json  TEXT NOT NULL,
  compat_json   TEXT,
  revision      INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE models_model (
  id                    TEXT PRIMARY KEY,
  provider_id           TEXT NOT NULL REFERENCES models_provider (id) ON DELETE CASCADE,
  model_id              TEXT NOT NULL,
  name                  TEXT NOT NULL,
  context_window        INTEGER NOT NULL,
  max_output_tokens     INTEGER NOT NULL,
  reasoning_levels_json TEXT NOT NULL,
  input_json            TEXT NOT NULL,
  revision              INTEGER NOT NULL,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  UNIQUE (provider_id, model_id)
) STRICT;
`,
};
