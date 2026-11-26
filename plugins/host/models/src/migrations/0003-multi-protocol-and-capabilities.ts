// Migration 3 of `models`: multi-protocol overrides, full URL mode, env-var credential references,
// Anthropic gateway options (`auth_mode`, `prompt_cache`), and per-model compat overrides.

import type { Migration } from "@sokami/host-storage";

/** Adds provider-level defaults and nullable per-model override columns. */
export const multiProtocolAndCapabilities: Migration = {
  version: 3,
  sql: `
ALTER TABLE models_provider ADD COLUMN full_url INTEGER NOT NULL DEFAULT 0;
ALTER TABLE models_provider ADD COLUMN api_key_env TEXT;
ALTER TABLE models_provider ADD COLUMN auth_mode TEXT NOT NULL DEFAULT 'default';
ALTER TABLE models_provider ADD COLUMN prompt_cache INTEGER NOT NULL DEFAULT 1;
ALTER TABLE models_model ADD COLUMN protocol TEXT;
ALTER TABLE models_model ADD COLUMN base_url TEXT;
ALTER TABLE models_model ADD COLUMN full_url INTEGER NOT NULL DEFAULT 0;
ALTER TABLE models_model ADD COLUMN compat_json TEXT;
ALTER TABLE models_model ADD COLUMN auth_mode TEXT;
ALTER TABLE models_model ADD COLUMN prompt_cache INTEGER;
`,
};
