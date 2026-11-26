// Migration 2 of `models`: per-provider proxy override and per-model custom reasoning-off parameter.

import type { Migration } from "@sokami/host-storage";

/** Adds optional `proxy_json` on `models_provider` and `reasoning_off_param` on `models_model`. */
export const proxyAndReasoningOff: Migration = {
  version: 2,
  sql: `
ALTER TABLE models_provider ADD COLUMN proxy_json TEXT;
ALTER TABLE models_model ADD COLUMN reasoning_off_param TEXT;
`,
};
