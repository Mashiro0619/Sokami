// Migration 4 of `models`: per-model multi-protocol selection (`protocols_json`).

import type { Migration } from "@sokami/host-storage";

/** Adds nullable `protocols_json` to `models_model` so a model can declare 1–4 supported wire protocols. */
export const multiProtocolSelection: Migration = {
  version: 4,
  sql: `
ALTER TABLE models_model ADD COLUMN protocols_json TEXT;
`,
};
