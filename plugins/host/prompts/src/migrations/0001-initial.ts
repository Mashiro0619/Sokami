// Initial schema for `@sokami/host-prompts`: 3-layer prompt overrides and active named presets.

import type { Migration } from "@sokami/host-storage";

export const initial: Migration = {
  version: 1,
  sql: `
CREATE TABLE prompts_template (
  id          TEXT    PRIMARY KEY,
  slot        TEXT    NOT NULL,
  scope       TEXT    NOT NULL,
  project_id  TEXT,
  preset_name TEXT,
  content     TEXT    NOT NULL,
  mode        TEXT    NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_prompts_template_unique
  ON prompts_template (slot, scope, COALESCE(project_id, ''), COALESCE(preset_name, ''));

CREATE TABLE prompts_active_preset (
  scope_key   TEXT    PRIMARY KEY,
  preset_name TEXT,
  updated_at  INTEGER NOT NULL
);
`,
};
